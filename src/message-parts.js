// Discord counts UTF-16 units; never split a surrogate pair. Preserve Markdown
// fences across physical messages, including a code line longer than one post.
const discordLimit = 2000;
export const speechLimit = 32000;
const fenceLine = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/;

export function splitDiscordText(text) {
  if (text.length <= discordLimit) return [text];
  if (text.length > speechLimit) throw new Error('Message exceeds 32000 characters');
  const parts = [];
  let chunk = '', open = null;
  function flush() {
    const separator = chunk.endsWith('\n') ? '' : '\n';
    parts.push(chunk + (open ? separator + open.mark : ''));
    chunk = open ? open.reopen + '\n' : '';
  }
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) || []) {
    const match = fenceLine.exec(line.replace(/\r?\n$/, ''));
    let after = open;
    // A backtick in the info string makes this an inline code span, not a
    // fenced block. Escaped delimiters do not match the line anchor.
    const validInfo = match && (match[1][0] !== '`' || !match[2].includes('`'));
    if (validInfo && !open && match[1].length < 100 && match[2].length < 100) {
      after = {mark: match[1], reopen: match[1] + match[2]};
    } else if (match && open && match[1][0] === open.mark[0] && match[1].length >= open.mark.length && !match[2].trim()) {
      after = null;
    }
    const reserve = after ? after.mark.length + 1 : 0;
    const newPrefix = open ? open.reopen.length + 1 : 0;
    if (chunk && chunk.length + line.length + reserve > discordLimit && newPrefix + line.length + reserve <= discordLimit) flush();
    let remaining = line;
    while (chunk.length + remaining.length + reserve > discordLimit) {
      let take = discordLimit - chunk.length - (open ? open.mark.length + 1 : 0);
      // Keep the boundary readable when possible without stranding long lines.
      const space = remaining.lastIndexOf(' ', take - 1);
      if (space >= take / 2) take = space + 1;
      if (take > 0 && /[\uD800-\uDBFF]/.test(remaining[take - 1])) take--;
      chunk += remaining.slice(0, take);
      remaining = remaining.slice(take);
      flush();
    }
    chunk += remaining;
    open = after;
  }
  if (chunk) parts.push(chunk + (open ? (chunk.endsWith('\n') ? '' : '\n') + open.mark : ''));
  return parts;
}

export function speechPart(message) {
  if (!message.author?.bot) return null;
  return /^(?:Part|長文) (\d+)\/(\d+)$/.exec(message.embeds?.[0]?.footer?.text || '');
}
