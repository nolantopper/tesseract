export function readPart21Text(source: Uint8Array, format: string) {
  if (source.length > 8 * 1024 * 1024)
    throw new Error(`${format} edits support files up to 8 MiB.`);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source);
  const structure = text.replace(/'(?:''|[^'])*'|"[^"]*"|\/\*[\s\S]*?\*\//g, (token) =>
    token.startsWith('/*') ? ' '.repeat(token.length) : '_'.repeat(token.length),
  );
  const [start, extra] = structure.matchAll(/\bDATA\s*;/gi);
  const end = /ENDSEC\s*;\s*END-ISO-10303-21\s*;\s*$/i.exec(structure)?.index;
  if (!start || extra || end === undefined || start.index >= end)
    throw new Error(`This ${format} file does not use a single editable data section.`);
  const dataStart = start.index + start[0].length;
  return { text, structure: structure.slice(dataStart, end), dataStart, end };
}

export function part21StringContents(value: string) {
  return [...value]
    .map((character) => {
      if (character === "'") return "''";
      if (character === '\\') return '\\\\';
      const point = character.codePointAt(0)!;
      if (point < 127) return character;
      const width = point <= 0xffff ? 4 : 8;
      return `\\X${width / 2}\\${point.toString(16).toUpperCase().padStart(width, '0')}\\X0\\`;
    })
    .join('');
}
