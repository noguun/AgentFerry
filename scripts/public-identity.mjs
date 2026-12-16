// Never report raw identities, messages or the contents of the local deny list.
export const maintainer = 'noguun <170904266+noguun@users.noreply.github.com>';

export function publicIdentity(value, ownerOnly) {
  if (value === maintainer) return true;
  if (ownerOnly) return false;
  // Contributors use their own GitHub handle and matching noreply address.
  const match = /^([a-z0-9][a-z0-9-]{0,38}) <(?:(\d+)\+)?\1@users\.noreply\.github\.com>$/i.exec(value);
  return Boolean(match && match[1].toLowerCase() !== 'noguun' && match[2] !== '170904266');
}

export function publicTrailers(message) {
  const credits = /^[ \t]*(?:co-authored-by|signed-off-by|reviewed-by|reported-by|tested-by|acked-by|suggested-by|helped-by)[ \t]*:[ \t]*(.*)$/gim;
  return [...message.matchAll(credits)].every(([, value]) => publicIdentity(value.trim(), false));
}

export function ciRange(event) {
  const pr = event.pull_request;
  if (pr) {
    // GITHUB_SHA is a synthetic merge on pull_request. Inspect the real commits.
    return {
      base: pr.base.sha, head: pr.head.sha,
      ownerOnly: pr.user.login === 'noguun' || pr.head.repo.id === pr.base.repo.id
    };
  }
  // A fast-forward may include reviewed contributions from other GitHub users.
  return { base: event.before, head: event.after, ownerOnly: false };
}
