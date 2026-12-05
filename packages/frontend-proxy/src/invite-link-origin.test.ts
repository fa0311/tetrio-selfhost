import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { patchInviteLinkOrigin } from './client'

const snapshotPath = '.tetrio-selfhost/client.json'

function fixture(copy: string, lookup: string): string {
  return [
    'function room(){COPY(`https://${c.domain}/${LOOKUP("roomid").innerHTML}`,"link")}',
    'function replay(e){COPY(`https://${c.domain}/#${e.target.textContent}`,"replay link")}',
    'function goto(t){if(t.startsWith(`https://${c.domain}/#`)){const n=t.replace(`https://${c.domain}/#`,"");return n}}',
    'function find(){return LOOKUP("tetra_find").value.replace(`https://${c.domain}/#`,"").replace("tetrio://","")}',
    'function join(){return LOOKUP("multi_join").value.replace("#","").replace(`https://${c.domain}/`,"").replace("tetrio://","")}',
    'function share(e){return [`score: https://${c.domain}/#R:${e.id}`,`https://${c.domain}/#R:${e.replayid}`]}',
  ]
    .join('\n')
    .replaceAll('COPY', copy)
    .replaceAll('LOOKUP', lookup)
}

describe('invite link origin patch', () => {
  test.each([
    ['Oi', 'xt'],
    ['Ri', 'vt'],
  ])('round-trips room and replay links with %s / %s', (copy, lookup) => {
    const { applied, code } = patchInviteLinkOrigin(fixture(copy, lookup))
    expect(applied).toBe(true)
    const origin = 'http://127.0.0.1:45678'
    const field = { innerHTML: '#ROOM42', value: '' }
    let copied = ''
    const actions = new Function(
      'location',
      'c',
      copy,
      lookup,
      code + '\nreturn {room,replay,goto,find,join,share}',
    )(
      { origin },
      { domain: 'tetr.io' },
      (url: string) => {
        copied = url
      },
      () => field,
    )
    actions.room()
    expect(copied).toBe(origin + '/#ROOM42')
    field.value = copied
    expect(actions.join()).toBe('ROOM42')
    actions.replay({ target: { textContent: 'R:example' } })
    expect(copied).toBe(origin + '/#R:example')
    field.value = copied
    expect(actions.find()).toBe('R:example')
    expect(actions.goto(copied)).toBe('R:example')
    expect(actions.share({ id: 'a', replayid: 'b' })).toEqual([
      'score: ' + origin + '/#R:a',
      origin + '/#R:b',
    ])
    for (const prefix of ['https://tetr.io/#', 'tetrio://', '']) {
      field.value = prefix + 'ROOM42'
      expect(actions.join()).toBe('ROOM42')
      field.value = prefix + 'R:example'
      expect(actions.find()).toBe('R:example')
    }
    expect(actions.goto('https://tetr.io/#R:example')).toBe('R:example')
  })

  test.skipIf(!existsSync(snapshotPath))('patches links in the downloaded game bundle', () => {
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      client: { scripts: Array<{ path: string; source: string }> }
    }
    const script = snapshot.client.scripts.find((entry) => entry.path === '/js/tetrio.js')
    if (!script) throw new Error('game bundle missing from snapshot')
    const result = patchInviteLinkOrigin(script.source)
    expect(result.applied).toBe(true)
    expect(result.code).toMatch(/`\$\{location\.origin\}\/\$\{\w+\("roomid"\)\.innerHTML\}`,"link"/)
    expect(result.code).toContain('`${location.origin}/#${e.target.textContent}`,"replay link"')
    expect(result.code).toContain('t.startsWith(location.origin+"/#")')
    expect(result.code).toContain('.replace(location.origin+"/#","")')
    expect(result.code).toContain('.replace(location.origin+"/","")')
    expect(result.code).toContain('${location.origin}/#R:${e.id}')
  })

  test('only share URLs change in the 20261129 generation sites', () => {
    const other = 'const other = `https://${c.domain}/other`'
    const result = patchInviteLinkOrigin(fixture('Ri', 'vt') + '\n' + other)
    expect(result.applied).toBe(true)
    expect(result.code).toContain(other)
  })

  test('fails closed on unknown or ambiguous layouts', () => {
    const source = fixture('Ri', 'vt')
    for (const invalid of [
      'console.log(1)',
      fixture('Ri', 'xt'),
      source.replace('vt("multi_join")', 'xt("multi_join")'),
      source + '\nRi(`https://${c.domain}/${vt("roomid").innerHTML}`,"link")',
    ]) {
      expect(patchInviteLinkOrigin(invalid)).toEqual({
        code: invalid,
        applied: false,
        replacements: 0,
      })
    }
  })
})
