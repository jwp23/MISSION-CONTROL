// What the dashboard says about the paths the server may not read, as
// /api/unreadable names them. `dismissed` holds those of the notices closed
// since the page was loaded. Returns null when there is nothing new to say.
export function accessNotice(unreadable, dismissed) {
  const paths = unreadable.filter(path => !dismissed.includes(path));
  if (paths.length === 0) return null;
  const which = paths.length === 1 ? 'this path' : 'these paths';
  return { message: `Access is missing to ${which}, so sessions may be missing or out of date:`, paths };
}
