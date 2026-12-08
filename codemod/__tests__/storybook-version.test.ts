import { describe, expect, it } from 'vitest'
import { isSupportedStorybook } from '../src/storybook-version'

describe('isSupportedStorybook', () => {
  it.each([
    { name: 'Storybook 9', input: '9.1.0', expected: false },
    { name: 'Storybook 10', input: '10.3.5', expected: false },
    { name: 'minimum prerelease', input: '11.0.0-alpha.0', expected: false },
    { name: 'minimum version', input: '11.0.0', expected: true },
    { name: 'newer patch', input: '11.0.2', expected: true },
    { name: 'newer prerelease', input: '11.1.0-alpha.0', expected: true },
    { name: 'next major', input: '12.0.0', expected: true },
    { name: 'unparseable', input: 'next', expected: false }
  ])('$name: $input → $expected', ({ input, expected }) => {
    expect(isSupportedStorybook(input)).toBe(expected)
  })
})
