/**
 * Oldest Storybook whose `csf-tools` the codemod is written against.
 */
export const MIN_STORYBOOK_VERSION = '11.0.0'

/**
 * Last addon release whose codemod runs on Storybook 9 and 10.
 */
export const LEGACY_CODEMOD_VERSION = '3.0.3'

/**
 * Whether the installed Storybook can run the codemod. Prereleases of
 * `MIN_STORYBOOK_VERSION` are older than it, as in semver: the 11.0.0
 * prereleases still shipped the previous `csf-tools`.
 *
 * @example
 * isSupportedStorybook('11.0.0') // true
 * isSupportedStorybook('11.0.0-alpha.0') // false
 */
export function isSupportedStorybook(version: string): boolean {
  const actual = parseVersion(version)
  const min = parseVersion(MIN_STORYBOOK_VERSION)
  if (actual == null || min == null) {
    return false
  }
  for (let i = 0; i < min.numbers.length; i++) {
    if (actual.numbers[i] !== min.numbers[i]) {
      return actual.numbers[i] > min.numbers[i]
    }
  }
  return !actual.prerelease
}

function parseVersion(
  version: string
): { numbers: number[]; prerelease: boolean } | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(-)?/.exec(version)
  if (match == null) {
    return null
  }
  return {
    numbers: match.slice(1, 4).map(Number),
    prerelease: match[4] != null
  }
}
