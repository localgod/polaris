import { describe, it, expect } from 'vitest'
import { isHttpUrl } from '../../../app/utils/http-url'

describe('[pin] isHttpUrl()', () => {
  it.each(['https://github.com/org/repo', 'http://example.com'])('accepts %s', (url) => {
    expect(isHttpUrl(url)).toBe(true)
  })

  it.each([
    'javascript:alert(1)',
    ' JavaScript:alert(1)',
    'data:text/html,x',
    'git+https://github.com/org/repo.git',
    'org.apache.tomcat:tomcat:9.0.0',
    '/relative',
    '',
    null,
    undefined
  ])('rejects %s', (url) => {
    expect(isHttpUrl(url)).toBe(false)
  })
})
