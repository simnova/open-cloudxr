// Patterns such as /\/+$/ rescan a long run of the character from every start
// position, so a crafted value can hold the server up. This reads each
// character at most once.
export function trimEndChars(text, chars) {
  let end = text.length;
  while (end > 0 && chars.includes(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}
