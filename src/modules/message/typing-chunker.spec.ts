import { chunkText } from './typing-chunker';

describe('chunkText', () => {
  it('returns short text untouched as a single chunk', () => {
    expect(chunkText('Your OTP is 482910', 280)).toEqual(['Your OTP is 482910']);
  });

  it('returns an empty array for empty or whitespace-only text', () => {
    expect(chunkText('', 280)).toEqual([]);
    expect(chunkText('   \n  ', 280)).toEqual([]);
  });

  it('splits on sentence boundaries and keeps the punctuation', () => {
    const text = 'First sentence here. Second sentence here. Third sentence here.';
    const chunks = chunkText(text, 30);
    expect(chunks).toEqual(['First sentence here.', 'Second sentence here.', 'Third sentence here.']);
  });

  it('treats ? and ! as boundaries too', () => {
    const chunks = chunkText('Are you there? Yes! Good.', 16);
    expect(chunks).toEqual(['Are you there?', 'Yes! Good.']);
  });

  it('splits on newlines', () => {
    const chunks = chunkText('Line one\nLine two\nLine three', 12);
    expect(chunks).toEqual(['Line one', 'Line two', 'Line three']);
  });

  it('packs several short sentences into one chunk while under the limit', () => {
    const chunks = chunkText('One. Two. Three.', 280);
    expect(chunks).toEqual(['One. Two. Three.']);
  });

  it('never splits a word when a sentence exceeds the limit', () => {
    const text = 'alpha bravo charlie delta echo foxtrot golf hotel';
    const chunks = chunkText(text, 20);
    // Reassembling on single spaces must reproduce the original words in order,
    // which is only possible if no word was cut in half.
    expect(chunks.join(' ').split(/\s+/)).toEqual(text.split(/\s+/));
  });

  it('never splits a URL even when it exceeds the limit', () => {
    const url = 'https://example.com/a/very/long/path/that/keeps/going/and/going?with=query&more=params';
    const chunks = chunkText(`Check this ${url} now`, 30);
    expect(chunks.some(c => c.includes(url))).toBe(true);
    for (const chunk of chunks) {
      // No chunk may contain a fragment of the URL without the whole thing.
      if (chunk.includes('https://')) expect(chunk).toContain(url);
    }
  });

  it('emits an over-length chunk rather than breaking a single unbreakable token', () => {
    const token = 'x'.repeat(100);
    expect(chunkText(token, 20)).toEqual([token]);
  });

  it('preserves emoji intact', () => {
    const chunks = chunkText('Hello 👋 there. Bye 🎉 now.', 18);
    expect(chunks.join(' ')).toContain('👋');
    expect(chunks.join(' ')).toContain('🎉');
  });

  it('produces no empty chunks', () => {
    const chunks = chunkText('A.  \n\n  B.   C.', 8);
    expect(chunks.every(c => c.trim().length > 0)).toBe(true);
  });

  it('preserves every word of a long multi-sentence body', () => {
    const text = Array.from({ length: 20 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
    const chunks = chunkText(text, 60);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join(' ').split(/\s+/)).toEqual(text.split(/\s+/));
  });

  it('tolerates a maxChars of zero or negative without looping forever', () => {
    expect(chunkText('hello world', 0)).toEqual(['hello', 'world']);
    expect(chunkText('hello world', -5)).toEqual(['hello', 'world']);
  });
});
