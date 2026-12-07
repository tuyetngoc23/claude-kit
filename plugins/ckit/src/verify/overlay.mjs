// Lets a type-check see some files with another content than the working tree has: what the
// index holds, or what a session started from. Nothing is copied; every path stays the real one.
import path from 'node:path';

// `files` maps an absolute path to the content to see there, or to null for a file that counts
// as absent. The host is changed in place: a compiler may keep the object it was given.
export function overlayHost(host, files) {
  if (!files?.size) return host;
  const seen = new Map([...files].map(([file, content]) => [path.resolve(file), content]));
  // A file that exists only in the overlay needs its directories to exist as well.
  const dirs = new Set();
  for (const [file, content] of seen) {
    if (content === null) continue;
    for (let dir = path.dirname(file); !dirs.has(dir); dir = path.dirname(dir)) dirs.add(dir);
  }
  const { fileExists, readFile, directoryExists } = host;
  host.fileExists = (file) => {
    const at = path.resolve(file);
    return seen.has(at) ? seen.get(at) !== null : fileExists.call(host, file);
  };
  host.readFile = (file, ...rest) => {
    const at = path.resolve(file);
    return seen.has(at) ? (seen.get(at) ?? undefined) : readFile.call(host, file, ...rest);
  };
  if (directoryExists)
    host.directoryExists = (dir) => dirs.has(path.resolve(dir)) || directoryExists.call(host, dir);
  return host;
}

// The roots a type-check gets beside a session's own files: `also` are absolute paths, taken
// when they match `test`, lie in `dir` and are not among `roots` already.
export function extraRoots(also, roots, dir, test) {
  const own = new Set(roots.map((file) => path.resolve(file)));
  return also.filter((file) => {
    const rel = path.relative(dir, file);
    const inside = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    return inside && test.test(file) && !file.endsWith('.d.ts') && !own.has(path.resolve(file));
  });
}
