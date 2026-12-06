// Deferred-tool metadata ranking. BM25 supplies term saturation, inverse
// document frequency, and length normalization; fractional prefix/substring
// credit preserves discovery for partial names without letting repetition win.

export interface ToolSearchDocument {
  name: string;
  description: string;
  namespace?: string;
}

const NAME_WEIGHT = 3;
const NAMESPACE_WEIGHT = 0.5;
const K1 = 1.5;
const B = 0.75;

function splitCamel(segment: string): string[] {
  return segment.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(" ");
}

export function toolSearchTokens(text: string): string[] {
  const out: string[] = [];
  for (const segment of text.split(/[^a-zA-Z0-9]+/)) {
    if (!segment) continue;
    for (const part of splitCamel(segment)) {
      const token = part.toLowerCase();
      if (token) out.push(token);
    }
  }
  return out;
}

function countMatches(tokens: readonly string[], term: string): number {
  return tokens.reduce((n, token) => n + (token === term ? 1 : 0), 0);
}

function countFuzzyMatches(tokens: readonly string[], term: string): number {
  let count = 0;
  for (const token of tokens) {
    if (token === term) count += 1;
    else if (token.startsWith(term)) count += 0.35;
    else if (term.length >= 3 && token.includes(term)) count += 0.1;
  }
  return count;
}

interface PreparedDocument {
  doc: ToolSearchDocument;
  index: number;
  nameTokens: string[];
  namespaceTokens: string[];
  descriptionTokens: string[];
  length: number;
}

function termFrequency(doc: PreparedDocument, term: string): number {
  return (
    NAME_WEIGHT * countFuzzyMatches(doc.nameTokens, term) +
    NAMESPACE_WEIGHT * countFuzzyMatches(doc.namespaceTokens, term) +
    countFuzzyMatches(doc.descriptionTokens, term)
  );
}

function exactFrequency(doc: PreparedDocument, term: string): number {
  return (
    NAME_WEIGHT * countMatches(doc.nameTokens, term) +
    NAMESPACE_WEIGHT * countMatches(doc.namespaceTokens, term) +
    countMatches(doc.descriptionTokens, term)
  );
}

export function rankToolSearchDocuments<T extends ToolSearchDocument>(
  documents: readonly T[],
  query: string | undefined,
): T[] {
  const q = query?.trim().toLowerCase();
  if (!q) return [...documents];
  const terms = [...new Set(toolSearchTokens(q))];
  if (terms.length === 0) return [];

  const prepared = documents.map((doc, index) => {
    const nameTokens = toolSearchTokens(doc.name);
    const namespaceTokens = toolSearchTokens(doc.namespace ?? "");
    const descriptionTokens = toolSearchTokens(doc.description);
    return {
      doc,
      index,
      nameTokens,
      namespaceTokens,
      descriptionTokens,
      length:
        NAME_WEIGHT * nameTokens.length +
        NAMESPACE_WEIGHT * namespaceTokens.length +
        descriptionTokens.length,
    } satisfies PreparedDocument;
  });
  const documentFrequency = new Map<string, number>();
  for (const doc of prepared) {
    const present = new Set(terms.filter((term) => exactFrequency(doc, term) > 0));
    for (const term of present) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
  }
  const averageLength = prepared.reduce((sum, doc) => sum + doc.length, 0) / Math.max(1, prepared.length);
  const idf = (term: string): number => {
    const df = documentFrequency.get(term) ?? 0;
    return Math.log(1 + (prepared.length - df + 0.5) / (df + 0.5));
  };
  const exactQueryBonus = terms.reduce((sum, term) => sum + idf(term), 0);

  return prepared
    .map((doc) => {
      let score = 0;
      for (const term of terms) {
        const tf = termFrequency(doc, term);
        if (tf === 0) continue;
        const norm = K1 * (1 - B + B * (doc.length / Math.max(1, averageLength)));
        score += idf(term) * ((tf * (K1 + 1)) / (tf + norm));
      }
      if (doc.doc.name.toLowerCase() === q) score += 2 * exactQueryBonus;
      return { doc: doc.doc, index: doc.index, score };
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || a.doc.name.localeCompare(b.doc.name) || a.index - b.index)
    .map((hit) => hit.doc);
}
