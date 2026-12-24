export function typstString(value) {
  return '"' + [...value].map(character => {
    if (character === '"' || character === '\\') return '\\' + character;
    if (character === '\n') return '\\n';
    if (character === '\t') return '\\t';
    if (/\p{Cc}/u.test(character)) return '\\u{' + character.codePointAt(0).toString(16) + '}';
    return character;
  }).join('') + '"';
}
