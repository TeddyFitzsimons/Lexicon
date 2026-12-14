#!/usr/bin/env node
// Lexicon MCP server: lets AI clients read, search, add, and remove words in the
// user's local Lexicon vocabulary file. Talks over stdio and touches a single
// JSON file, the same one the Lexicon desktop app reads at launch.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { promises as fs } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
// Copied from the app's src/lib/ipa.ts at build time, so both use one converter.
import { ipaToReadable } from './ipa.gen.js';

const BUNDLE_ID = 'io.github.teddyfitzsimons.lexicon';

function defaultDataDir(): string {
  const env = process.env.LEXICON_DATA_DIR;
  if (env) return env;
  const home = homedir();
  switch (platform()) {
    case 'darwin':
      return join(home, 'Library', 'Application Support', BUNDLE_ID);
    case 'win32':
      return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), BUNDLE_ID);
    default:
      return join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), BUNDLE_ID);
  }
}

const DATA_DIR = defaultDataDir();
const WORDS_FILE = join(DATA_DIR, 'vocabulary.json');

type Word = {
  id: string;
  term: string;
  definition: string;
  partOfSpeech: string;
  example: string;
  [key: string]: unknown;
};

async function readWords(): Promise<Word[]> {
  try {
    const raw = await fs.readFile(WORDS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('vocabulary.json is not an array');
    return parsed as Word[];
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw e;
  }
}

// Atomic write: same tmp+rename pattern the Lexicon desktop app uses, so a crash
// mid-write can never leave vocabulary.json half-written.
async function writeWords(words: Word[]): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmp = WORDS_FILE + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(words, null, 2) + '\n');
  await fs.rename(tmp, WORDS_FILE);
}

const PARTS = ['Noun', 'Verb', 'Adjective', 'Adverb', 'Pronoun', 'Preposition', 'Conjunction', 'Interjection', 'Determiner', 'Other'];

function normalizePart(input: string): string {
  const match = PARTS.find(p => p.toLowerCase() === input.trim().toLowerCase());
  return match ?? 'Other';
}

// ---- Full entries: the same shape the desktop app saves (see src/lib/words.ts and senses.ts).

type Related = { term: string; url: string };
type Relations = { synonyms: Related[]; antonyms: Related[]; relatedForms: Related[] };
type Subsense = { id: string; definition: string; examples: string[] } & Relations;
type Sense = Subsense & { subsenses: Subsense[] };

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const texts = (v: unknown) => (Array.isArray(v) ? v.map(text).filter(Boolean) : []);
const related = (v: unknown): Related[] => texts(v).map(term => ({ term, url: '' }));
const objects = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)) : [];

function readRelations(x: Record<string, unknown>): Relations {
  return { synonyms: related(x.synonyms), antonyms: related(x.antonyms), relatedForms: related(x.relatedForms) };
}

function readSubsense(x: Record<string, unknown>): Subsense {
  return { id: randomUUID(), definition: text(x.definition), examples: texts(x.examples), ...readRelations(x) };
}

function readSense(x: Record<string, unknown>): Sense {
  const subsenses = objects(x.subsenses).map(readSubsense);
  const sense = { ...readSubsense(x), subsenses };
  if (!sense.definition && !subsenses.length) throw new Error('every definition needs text or subdefinitions');
  if (subsenses.some(s => !s.definition)) throw new Error('every subdefinition needs text');
  return sense;
}

/** First definition with text, in reading order: what the app shows as the word's main definition. */
function firstDefinition(senses: Sense[]): string {
  for (const s of senses) {
    if (s.definition) return s.definition;
    const sub = s.subsenses.find(x => x.definition);
    if (sub) return sub.definition;
  }
  return '';
}

function allExamples(senses: Sense[]): string[] {
  return senses.flatMap(s => [...s.examples, ...s.subsenses.flatMap(x => x.examples)]);
}

/** IPA in the app's format (/ˈlɛk.sɪ.kɑn/) plus its readable respelling, derived by the app's own converter. */
function readPronunciation(a: Record<string, unknown>) {
  const pronunciation = text(a.pronunciation);
  const manual = text(a.readablePronunciation);
  if (!pronunciation) return { pronunciation: '', readablePronunciation: manual, readableManuallyEdited: !!manual };
  const converted = ipaToReadable(pronunciation);
  if (!converted.ok && !manual) throw new Error(`pronunciation: ${converted.reason} Fix the IPA or pass readablePronunciation.`);
  const readablePronunciation = manual || (converted.ok ? converted.readable : '');
  return { pronunciation, readablePronunciation, readableManuallyEdited: !!manual && !(converted.ok && converted.readable === manual) };
}

/** Senses from the input: either a full `senses` list or the simple definition + example form. */
function readSenses(a: Record<string, unknown>): Sense[] | null {
  const given = objects(a.senses);
  if (given.length) return given.map(readSense);
  const definition = text(a.definition);
  if (!definition) return null;
  const example = text(a.example);
  return [{ id: randomUUID(), definition, examples: example ? [example] : [], subsenses: [], ...readRelations(a) }];
}

const relationsSchema = {
  synonyms: { type: 'array', items: { type: 'string' }, description: 'Synonyms for this meaning.' },
  antonyms: { type: 'array', items: { type: 'string' }, description: 'Antonyms for this meaning.' },
  relatedForms: { type: 'array', items: { type: 'string' }, description: 'Related word forms (e.g. noun or adverb forms).' },
};
const subsenseSchema = {
  type: 'object',
  properties: {
    definition: { type: 'string' },
    examples: { type: 'array', items: { type: 'string' }, description: 'Example sentences for this meaning.' },
    ...relationsSchema,
  },
  required: ['definition'],
};
const entryProperties = {
  partOfSpeech: { type: 'string', description: `One of: ${PARTS.join(', ')}.` },
  pronunciation: {
    type: 'string',
    description: 'General American IPA in slashes, syllables separated by dots, primary stress mark (ˈ) at the start of the stressed syllable, e.g. /ˈlɛk.sɪ.kɑn/ or /ɪn.ˈkrɛdʒ.ə.ləs/. The readable respelling (LEK-si-kon) is derived from it.',
  },
  readablePronunciation: {
    type: 'string',
    description: 'Optional. Overrides the derived respelling (e.g. AIR for /ɛɹ/). Leave out to derive it from the IPA.',
  },
  senses: {
    type: 'array',
    description: 'Numbered definitions (1, 2, 3), Merriam-Webster style. A definition may hold lettered subdefinitions (1a, 1b); a definition that only groups subdefinitions can have an empty definition.',
    items: {
      type: 'object',
      properties: {
        ...subsenseSchema.properties,
        subsenses: { type: 'array', items: subsenseSchema, description: 'Lettered subdefinitions (a, b, ...).' },
      },
    },
  },
  definition: { type: 'string', description: 'Simple form: a single definition. Ignored when senses is given.' },
  example: { type: 'string', description: 'Simple form: one example sentence. Ignored when senses is given.' },
  favorite: { type: 'boolean' },
};

function summary(w: Word) {
  return {
    id: w.id, term: w.term, partOfSpeech: w.partOfSpeech,
    pronunciation: w.pronunciation, readablePronunciation: w.readablePronunciation,
    definition: w.definition, senses: w.senses,
  };
}

function findWord(words: Word[], a: Record<string, unknown>): number {
  const id = typeof a.id === 'string' ? a.id : undefined;
  const term = typeof a.term === 'string' ? a.term.trim().toLowerCase() : undefined;
  if (!id && !term) throw new Error('id or term is required');
  return words.findIndex(w => (id && w.id === id) || (!id && term && String(w.term ?? '').toLowerCase() === term));
}

const server = new Server(
  { name: 'lexicon', version: '0.2.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'list_words',
      description: `List words in the Lexicon vocabulary. Returns term, definition, part of speech, and id for each entry. Vocabulary file: ${WORDS_FILE}`,
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Max number of words to return (default 100).' },
        },
      },
    },
    {
      name: 'search_words',
      description: 'Case-insensitive search across term, definition, and example. Returns matching words.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text to search for.' },
          limit: { type: 'integer', minimum: 1, maximum: 1000 },
        },
        required: ['query'],
      },
    },
    {
      name: 'add_word',
      description: 'Add one complete word to the Lexicon vocabulary: pronunciation (IPA), every common meaning as numbered definitions and lettered subdefinitions, an example sentence for each meaning, and synonyms, antonyms and related forms per meaning. Fill all of these, as a good dictionary entry would. Fails if the term already exists (use update_word). If the Lexicon desktop app is running, relaunch it to see the word.',
      inputSchema: {
        type: 'object',
        properties: { term: { type: 'string', description: 'The word itself, capitalized like the other entries (e.g. "Vivacious").' }, ...entryProperties },
        required: ['term', 'partOfSpeech'],
      },
    },
    {
      name: 'update_word',
      description: 'Change an existing word, found by id or exact term. Only the fields you pass change; senses, when passed, replace all definitions. Keeps the id, added date and favorite unless given.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The word id. Takes precedence over term.' },
          term: { type: 'string', description: 'The exact term to find (case-insensitive).' },
          newTerm: { type: 'string', description: 'Rename the word.' },
          ...entryProperties,
        },
      },
    },
    {
      name: 'get_word',
      description: 'Return one word in full (pronunciation, every definition, examples and related terms), by id or exact term.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' }, term: { type: 'string' } },
      },
    },
    {
      name: 'delete_word',
      description: 'Remove a word by id or by exact term. Returns the word that was removed.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The word id. Takes precedence over term.' },
          term: { type: 'string', description: 'The exact term (case-insensitive).' },
        },
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async request => {
  const { name, arguments: args } = request.params;
  const a = (args ?? {}) as Record<string, unknown>;

  try {
    if (name === 'list_words') {
      const words = await readWords();
      const limit = typeof a.limit === 'number' ? a.limit : 100;
      const slim = words.slice(0, limit).map(w => ({
        id: w.id,
        term: w.term,
        definition: w.definition,
        partOfSpeech: w.partOfSpeech,
      }));
      return { content: [{ type: 'text', text: JSON.stringify({ total: words.length, returned: slim.length, words: slim }, null, 2) }] };
    }

    if (name === 'search_words') {
      const query = String(a.query ?? '').trim().toLowerCase();
      if (!query) throw new Error('query is required');
      const limit = typeof a.limit === 'number' ? a.limit : 50;
      const words = await readWords();
      const matches = words
        .filter(w =>
          String(w.term ?? '').toLowerCase().includes(query) ||
          String(w.definition ?? '').toLowerCase().includes(query) ||
          String(w.example ?? '').toLowerCase().includes(query))
        .slice(0, limit)
        .map(w => ({ id: w.id, term: w.term, definition: w.definition, partOfSpeech: w.partOfSpeech, readablePronunciation: w.readablePronunciation, example: w.example }));
      return { content: [{ type: 'text', text: JSON.stringify({ matches: matches.length, words: matches }, null, 2) }] };
    }

    if (name === 'add_word') {
      const term = text(a.term);
      if (!term) throw new Error('term is required');
      const senses = readSenses(a);
      if (!senses) throw new Error('give senses (or at least a definition)');
      const words = await readWords();
      if (words.some(w => String(w.term ?? '').toLowerCase() === term.toLowerCase())) {
        throw new Error(`"${term}" is already in your vocabulary; use update_word to change it`);
      }
      const examples = allExamples(senses);
      // The app stores the local date (YYYY-MM-DD) the word was added.
      const now = new Date();
      const addedAt = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      const word: Word = {
        id: randomUUID(),
        term,
        definition: firstDefinition(senses),
        senses,
        partOfSpeech: normalizePart(String(a.partOfSpeech ?? '')),
        ...readPronunciation(a),
        examples,
        example: examples[0] ?? '',
        synonyms: [],
        antonyms: [],
        relatedForms: [],
        favorite: a.favorite === true,
        addedAt,
      };
      words.push(word);
      await writeWords(words);
      return { content: [{ type: 'text', text: `Added "${term}" (${word.readablePronunciation || 'no pronunciation'}, ${senses.length} definition${senses.length === 1 ? '' : 's'}). Lexicon now has ${words.length} words. If the Lexicon desktop app is open, relaunch it to see it.` }] };
    }

    if (name === 'update_word') {
      const words = await readWords();
      const index = findWord(words, a);
      if (index === -1) throw new Error('No matching word found');
      const word = { ...words[index] };
      const newTerm = text(a.newTerm);
      if (newTerm) {
        if (words.some((w, i) => i !== index && String(w.term ?? '').toLowerCase() === newTerm.toLowerCase())) throw new Error(`"${newTerm}" already exists`);
        word.term = newTerm;
      }
      if (text(a.partOfSpeech)) word.partOfSpeech = normalizePart(String(a.partOfSpeech));
      if ('pronunciation' in a || 'readablePronunciation' in a) {
        Object.assign(word, readPronunciation({ pronunciation: a.pronunciation ?? word.pronunciation, readablePronunciation: a.readablePronunciation }));
      }
      if (objects(a.senses).length || text(a.definition)) {
        const senses = readSenses(a)!;
        const examples = allExamples(senses);
        Object.assign(word, { senses, definition: firstDefinition(senses), examples, example: examples[0] ?? '' });
      }
      if (typeof a.favorite === 'boolean') word.favorite = a.favorite;
      words[index] = word;
      await writeWords(words);
      return { content: [{ type: 'text', text: `Updated "${word.term}". If the Lexicon desktop app is open, relaunch it to see the change.` }] };
    }

    if (name === 'get_word') {
      const words = await readWords();
      const index = findWord(words, a);
      if (index === -1) throw new Error('No matching word found');
      return { content: [{ type: 'text', text: JSON.stringify(summary(words[index]), null, 2) }] };
    }

    if (name === 'delete_word') {
      const words = await readWords();
      const id = typeof a.id === 'string' ? a.id : undefined;
      const term = typeof a.term === 'string' ? a.term.trim().toLowerCase() : undefined;
      if (!id && !term) throw new Error('id or term is required');
      const index = words.findIndex(w =>
        (id && w.id === id) || (term && String(w.term ?? '').toLowerCase() === term));
      if (index === -1) throw new Error('No matching word found');
      const [removed] = words.splice(index, 1);
      await writeWords(words);
      return { content: [{ type: 'text', text: `Removed "${removed.term}". Lexicon now has ${words.length} word${words.length === 1 ? '' : 's'}.` }] };
    }

    throw new Error(`Unknown tool: ${name}`);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { isError: true, content: [{ type: 'text', text: message }] };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
