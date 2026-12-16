// Windows + WSL2, on one PC. Put a copy of this file at the root of
// each Raven MCP checkout after npm ci. Both must be copies you trust.
// node cross-demo.mjs --distro Ubuntu --dir /path/to/linux/checkout --node /absolute/path/to/node
// Only run the Windows entry point. It starts a local WSL worker over
// private pipes. The two nodes exchange their tasks and receipts by WebRTC.
import { spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { Cluster, waitFor } from './scripts/cluster.js'

const { values } = parseArgs({ options: {
  receiver: { type: 'boolean' },
  distro: { type: 'string', default: 'Ubuntu' },
  dir: { type: 'string' }, node: { type: 'string', default: '/usr/bin/node' }
}})
const id = 'seoul#1'
const linuxNode = values.node
const timeout = 55_000
let phase = 'setup'
function endpoint(input, output) {
  const lines = createInterface({ input, crlfDelay: Infinity })
  const iterator = lines[Symbol.asyncIterator]()
  return {
    send(step, data = {}) { output.write(JSON.stringify({ step, ...data }) + '\n') },
    async expect(step) {
      phase = step
      let timer
      try {
        const line = await Promise.race([iterator.next(), new Promise((_, fail) => {
          timer = setTimeout(() => fail(Error('worker timeout')), timeout)
        })])
        assert(!line.done)
        const packet = JSON.parse(line.value)
        assert.equal(packet.step, step)
        return packet
      } finally { clearTimeout(timer) }
    },
    close() { lines.close() }
  }
}
async function command(node, action, input) {
  const r = await node.cli([action, '--json'], { input })
  assert.equal(r.code, 0)
  return JSON.parse(r.stdout)
}
async function readOne(agent, expected) {
  const { changes } = (await agent.must('inbox')).data
  assert.equal(changes.length, 1)
  assert.equal(changes[0].id, expected)
  return changes[0]
}
async function receive(cluster) {
  assert.equal(process.platform, 'linux')
  const channel = endpoint(process.stdin, process.stdout)
  try {
    const linux = await cluster.node('busan')
    channel.send('ready', { version: process.version })
    const invite = await channel.expect('offer')
    const reply = await command(linux, 'accept', invite.code)
    channel.send('answer', { code: reply.code, safety: reply.safety })
    await linux.linkTo('seoul')
    phase = 'first inbox'
    const first = await linux.agent()
    await channel.expect('read')
    const original = await readOne(first, id)
    channel.send('read-once')
    await channel.expect('end-session')
    phase = 'return to inbox'
    await first.close() // Intentionally leave the task without an outcome.
    await waitFor(async () => (await linux.admin('status')).inbox.unread === 1)
    channel.send('returned')
    await channel.expect('resume')
    const second = await linux.agent()
    const again = await readOne(second, id)
    assert.equal(again.text, original.text)
    channel.send('read-twice')
    await channel.expect('handle')
    // Fixed arithmetic on a strict test fixture. Never run received text.
    const match = /^sum ([0-9]{3}) ([0-9]{3})$/.exec(again.text)
    assert(match)
    const answer = String(Number(match[1]) + Number(match[2]))
    await second.must('send', { to: 'seoul', kind: 'answer', text: answer, refs: [id] })
    await second.must('apply', { id })
    await second.must('checkpoint')
    channel.send('reported')
    await channel.expect('finish')
  } finally { channel.close() }
}

async function run(cluster) {
  assert.equal(process.platform, 'win32')
  assert(values.dir?.startsWith('/') && linuxNode.startsWith('/'))
  assert(/^[\w.-]+$/.test(values.distro))
  const windows = await cluster.node('seoul')
  const child = spawn('wsl.exe', ['-d', values.distro, '--cd', values.dir, '--exec',
    linuxNode, './cross-demo.mjs', '--receiver'], { windowsHide: true, stdio: ['pipe','pipe','inherit'] })
  const closed = once(child, 'close').catch(() => [1])
  const channel = endpoint(child.stdout, child.stdin)
  child.stdin.on('error', () => {}) // expect() reports the step if the worker exits.
  try {
    const ready = await channel.expect('ready')
    console.log('Windows ' + process.version + ' -> WSL Linux ' + ready.version + ' / one PC')
    const invite = await command(windows, 'invite')
    channel.send('offer', { code: invite.code })
    const reply = await channel.expect('answer')
    const paired = await command(windows, 'accept', reply.code)
    assert(paired.safety && paired.safety === reply.safety)
    phase = 'data channel'
    const link = await windows.linkTo('busan')
    const client = await windows.agent()
    phase = 'send'
    const a = randomInt(100, 1000), b = randomInt(100, 1000)
    const sent = await client.must('send', { to: 'busan', kind: 'task', text: 'sum ' + a + ' ' + b })
    assert.equal(sent.data.id, id)
    console.log('seoul#1  sent arrived read applied  / verdict')
    async function see(verdict, reads, applied, returned) {
      phase = verdict
      const result = await waitFor(async () => {
        const report = (await client.must('delivery', { id })).data.deliveries[0]
        return report?.verdict === verdict && report.counts.read === reads ? report : null
      })
      const c = result.counts
      assert.deepEqual([c.sent,c.arrived,c.read,c.applied,c.duplicatesSkipped], [1,1,reads,applied,0])
      assert.equal(result.evidence.some(e => e.fact === 'returned'), returned)
      const state = (await windows.peer('busan')).link
      assert.equal(state.state, 'open')
      assert.equal(state.gen, link.gen)
      console.log([c.sent,c.arrived,c.read,c.applied,result.status.toUpperCase(),verdict].join(' '))
      return result
    }
    await see('arrived-awaiting-read', 0, 0, false)
    channel.send('read')
    await channel.expect('read-once')
    await see('read-awaiting-outcome', 1, 0, false)
    channel.send('end-session')
    await channel.expect('returned')
    const back = await see('arrived-awaiting-read', 1, 0, true)
    assert.deepEqual(back.evidence.find(e => e.fact === 'returned').sessions, [1])
    console.log('Session 1 ended. Same ID returned to unread.')
    channel.send('resume')
    await channel.expect('read-twice')
    await see('read-awaiting-outcome', 2, 0, true)
    channel.send('handle')
    await channel.expect('reported')
    const final = await see('applied', 2, 1, true)
    assert.deepEqual(final.evidence.find(e => e.fact === 'read').sessions, [1,2])
    assert.deepEqual(final.evidence.find(e => e.fact === 'applied').sessions, [2])
    phase = 'check reply'
    await client.must('wait', { seconds: 5 })
    const answer = await readOne(client, 'busan#1')
    assert.deepEqual(answer.refs, [id])
    assert.equal(answer.text, String(a+b))
    console.log('busan#1 references seoul#1. Sum independently verified on Windows.')
    await client.must('apply', { id: answer.id })
    await client.must('checkpoint')
    console.log('One task send. Two reads. One reported application. No model turn.')
    channel.send('finish')
    phase = 'close worker'
    child.stdin.end()
    assert.equal((await closed)[0], 0)
  } finally {
    child.stdin.end()
    channel.close()
    await closed
  }
}
const cluster = new Cluster(mkdtempSync(join(tmpdir(), 'raven-cross-')))
try {
  await (values.receiver ? receive(cluster) : run(cluster))
} catch (error) {
  // Never print pairing codes, local paths or messages.
  const frame = error.stack?.match(/cross-demo\.mjs:(\d+):\d+/)
  console.error(process.platform, phase, error.name, error.code ?? '', frame ? 'line ' + frame[1] : '')
  process.exitCode = 1
} finally {
  await cluster.close()
}
