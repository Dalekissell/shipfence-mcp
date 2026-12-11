// What scripts/bundle-check.mjs decides about the manifest's resources, kept apart from the
// bundler so it can be tested on its own (test/manifest-resources.test.js). Pure: the file
// system is asked through the `isDirectory` and `isFile` functions the caller passes in.
import { posix } from 'node:path';

const SOURCE_FILE = /\.(jsx?|tsx?)$/;
const ICON_PREFIX = 'resource:';

/**
 * A resource is a UI Kit screen (one source file, which is bundled) or a folder of static
 * files such as icons (uploaded as it is). A path that names a source file is never static,
 * whatever the file system says.
 */
export function splitResources(manifest, isDirectory) {
  const all = manifest.resources || [];
  const isStatic = (r) => !SOURCE_FILE.test(r.path) && isDirectory(r.path) === true;
  return { ui: all.filter((r) => !isStatic(r)), statics: all.filter(isStatic) };
}

/** Every `icon: resource:...` in the manifest's modules, with the module that names it. */
export function iconReferences(manifest) {
  return Object.entries(manifest.modules || {}).flatMap(([type, list]) =>
    (Array.isArray(list) ? list : [])
      .filter((m) => typeof m.icon === 'string' && m.icon.startsWith(ICON_PREFIX))
      .map((m) => ({ where: `${type} ${m.key}`, icon: m.icon })),
  );
}

/** Why one `resource:<key>;<file>` reference does not resolve, or `null` when it does. */
export function iconProblem(icon, statics, isFile) {
  const parts = icon.slice(ICON_PREFIX.length).split(';');
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') return 'it is not in the form resource:<resource key>;<file>';
  const [key, file] = parts;
  const resource = statics.find((r) => r.key === key);
  if (!resource) return `"${key}" is not a declared static resource`;
  if (file.startsWith('/') || /^[a-zA-Z]:/.test(file)) return 'the file path is absolute';
  if (file.split(/[\\/]/).includes('..')) return 'the file path leaves the resource folder';
  if (isFile(posix.join(resource.path, file)) !== true) return `${posix.join(resource.path, file)} is not a file`;
  return null;
}

/**
 * One entry for each icon reference that was checked: `{ where, icon, problem }`, where
 * `problem` is `null` when the reference names a file in a declared static resource.
 */
export function checkIcons(manifest, isDirectory, isFile) {
  const { statics } = splitResources(manifest, isDirectory);
  return iconReferences(manifest).map((ref) => ({ ...ref, problem: iconProblem(ref.icon, statics, isFile) }));
}
