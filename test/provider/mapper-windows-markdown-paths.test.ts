// Issue #369: AGY blends DSH's `<...>` example with Windows drive letters into
// `</D:/...>` destinations. The streaming normalizer must strip only the
// leading slash in front of the drive letter, for links and images alike, while
// keeping CommonMark angle brackets (and spaces inside them) intact.
import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeFileLinks } from '../../src/provider/mapper/text.ts'

test('normalizeFileLinks strips leading slashes before Windows drives in links and images', () => {
  assert.equal(
    normalizeFileLinks('[demo](</D:/work/project/demo.mp4>)'),
    '[demo](<D:/work/project/demo.mp4>)',
  )
  assert.equal(
    normalizeFileLinks('![demo](</D:/work/project/preview.png>)'),
    '![demo](<D:/work/project/preview.png>)',
  )
  assert.equal(
    normalizeFileLinks('![space](</D:/My Projects/preview image.png>)'),
    '![space](<D:/My Projects/preview image.png>)',
  )
  assert.equal(normalizeFileLinks('[bare](/D:/work/project/demo.mp4)'), '[bare](D:/work/project/demo.mp4)')
  assert.equal(normalizeFileLinks('![bare](/D:/work/project/preview.png)'), '![bare](D:/work/project/preview.png)')
  assert.equal(normalizeFileLinks('[multi](//D:/work/demo.mp4)'), '[multi](D:/work/demo.mp4)')
  // POSIX absolute paths and ordinary URLs must stay untouched.
  assert.equal(normalizeFileLinks('![unix](/home/user/preview.png)'), '![unix](/home/user/preview.png)')
  assert.equal(normalizeFileLinks('[unix](/home/user/readme.md)'), '[unix](/home/user/readme.md)')
  assert.equal(normalizeFileLinks('[web](https://example.com/a.png)'), '[web](https://example.com/a.png)')
})
