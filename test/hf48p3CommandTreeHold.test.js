/* eslint-env mocha */
// HF48-P3 — the declare_commands HOLD. THE CLASS: Forge 1.21.11 + a 10-jar
// pack (the HF48 census): the server sends declare_commands at play entry
// while the argument-type table is still being derived in the play-entry
// scan worker; the boundary parsed the frame against NO table, met the
// loader's parser ids (63,58,62) and DROPPED the tree for the session
// ("119/193 nodes, derived table: none") — every server command gone
// (tellraw grant withdrawn, /config, mod commands, tab completion). The fix:
// a table that is pending ({derived:false, pendingSource, whenSettled})
// holds the raw frame; the parse runs when the table settles or the budget
// elapses and is delivered through the deserializer's own 'data' path.
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const { EventEmitter } = require('events')
const { installDeclareCommandsBoundary, DEFAULT_COMMAND_TREE_HOLD_MS } = require('../src/client/declareCommandsBoundary')

const FRAME = Buffer.from(fs.readFileSync(path.join(__dirname, 'fixtures', 'hf45-declare-commands-neoforge-26.2.hex'), 'utf8').trim(), 'hex')
const MODDED_EXT = { parsers: [{ id: 62, name: 'neoforge:enum', fields: [{ name: 'utf0', type: 'string' }] }, { id: 63, name: 'neoforge:modid', fields: [] }] }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function fakeClient (version = '26.2') {
  const c = new EventEmitter()
  c.version = version
  c.state = 'play'
  c.passthrough = 0
  const des = new EventEmitter()
  des.parsePacketBuffer = (buf) => { c.passthrough++; return { data: { name: 'other', params: {} }, metadata: { size: buf.length }, buffer: buf, fullBuffer: buf } }
  c.deserializer = des
  c.delivered = []
  des.on('data', (p) => c.delivered.push(p))
  return c
}

/** A table whose derivation is in flight: settle(extension) lands the table, then runs the boundary's waiters. */
function pendingTable (source = 'forge-registry-snapshot') {
  const waiters = []
  const table = { derived: false, source: null, registrySize: 0, extension: null, receipt: null, pendingSource: source, whenSettled: (cb) => waiters.push(cb) }
  table.settle = (extension) => {
    if (extension) { table.derived = true; table.source = source; table.registrySize = 64; table.extension = extension; table.receipt = { abstains: [] } } else table.receipt = { error: 'derivation failed', abstains: [] }
    table.pendingSource = null; table.whenSettled = null
    for (const cb of waiters.splice(0)) cb(table)
  }
  table.waiters = waiters
  return table
}

describe('HF48-P3 declareCommandsBoundary — the hold while the argument-type table is in flight', function () {
  it('the default hold budget equals the play-entry scan budget (120 s): the scheduler settles the table at its own budget, the boundary only backstops a scheduler that never answers', () => {
    assert.strictEqual(DEFAULT_COMMAND_TREE_HOLD_MS, 120000)
  })

  it('GREEN — a pending table HOLDS the frame (nothing reaches nmp, the hold is logged); the settle releases it: parsed with the extension, 41/41 nodes, 0 unknown ids, delivered on the deserializer data path, receipt held_ms + released_by=scan-settled', async () => {
    const c = fakeClient()
    const logs = []
    installDeclareCommandsBoundary(c, { log: (m) => logs.push(m) })
    const table = pendingTable()
    c.minepalCommandArgumentTypes = table
    const out = c.deserializer.parsePacketBuffer(FRAME)
    assert.strictEqual(out.data.name, 'declare_commands_held'); assert.strictEqual(out.data.params.source, 'forge-registry-snapshot'); assert.strictEqual(out.metadata.size, FRAME.length)
    const st = c._hf45DeclareCommandsBoundary
    assert.strictEqual(st.held, 1); assert.ok(st.hold, 'hold active'); assert.strictEqual(st.frames, 0); assert.strictEqual(c.minepalCommandTree, undefined)
    assert.strictEqual(logs.length, 1); assert.ok(/HELD/.test(logs[0]) && /forge-registry-snapshot/.test(logs[0]) && /120000 ms/.test(logs[0]), logs[0])
    assert.strictEqual(table.waiters.length, 1)
    assert.deepStrictEqual(c.delivered, [])
    await sleep(15)
    table.settle(MODDED_EXT)
    assert.strictEqual(st.hold, null); assert.strictEqual(st.frames, 1); assert.strictEqual(st.parsed, 1); assert.strictEqual(st.drops, 0)
    assert.strictEqual(c.delivered.length, 1)
    const d = c.delivered[0]
    assert.strictEqual(d.data.name, 'declare_commands'); assert.strictEqual(d.data.params.nodes.length, 41); assert.strictEqual(d.data.params.rootIndex, 0)
    assert.strictEqual(d.buffer, FRAME); assert.strictEqual(d.fullBuffer, FRAME); assert.strictEqual(d.metadata.size, FRAME.length)
    const t = c.minepalCommandTree
    assert.strictEqual(t.parsed, true); assert.deepStrictEqual(t.unknown_parser_ids, []); assert.deepStrictEqual([...t.extended_parser_ids].sort(), [62, 63]); assert.strictEqual(t.bytes_unconsumed, 0)
    assert.ok(t.held_ms >= 10, `held_ms ${t.held_ms}`); assert.strictEqual(t.released_by, 'scan-settled'); assert.strictEqual(t.table.derived, true); assert.deepStrictEqual(t.table.derived_ids, [62, 63])
    assert.strictEqual(logs.length, 2); assert.ok(/parsed: 41\/41/.test(logs[1]) && /after a \d+ ms hold/.test(logs[1]) && /released by scan-settled/.test(logs[1]), logs[1])
  })

  it('the budget path: the table never settles -> at holdMs the frame is parsed with whatever exists (today: dropped naming 62,63), delivered as declare_commands_dropped, command_tree_dropped emitted, released_by=hold-budget — the frame is never lost', async () => {
    const c = fakeClient()
    const logs = []
    installDeclareCommandsBoundary(c, { log: (m) => logs.push(m), holdMs: 40 })
    c.minepalCommandArgumentTypes = pendingTable('fabric-registry-sync')
    let dropped = null
    c.on('command_tree_dropped', (r) => { dropped = r })
    assert.strictEqual(c.deserializer.parsePacketBuffer(FRAME).data.name, 'declare_commands_held')
    await sleep(20)
    assert.ok(c._hf45DeclareCommandsBoundary.hold, 'still held before the budget'); assert.strictEqual(dropped, null)
    await sleep(80)
    assert.strictEqual(c._hf45DeclareCommandsBoundary.hold, null)
    assert.strictEqual(c.delivered.length, 1); assert.strictEqual(c.delivered[0].data.name, 'declare_commands_dropped')
    assert.ok(dropped); assert.deepStrictEqual([...dropped.unknown_parser_ids].sort(), [62, 63]); assert.strictEqual(dropped.released_by, 'hold-budget'); assert.ok(dropped.held_ms >= 40, `held_ms ${dropped.held_ms}`)
    assert.strictEqual(dropped.table.derived, false); assert.strictEqual(dropped.table.source, null)
    assert.ok(/DROPPED/.test(logs[1]) && /derived table: none/.test(logs[1]) && /released by hold-budget/.test(logs[1]), logs[1])
  })

  it('no derivation pending = no hold, byte-identical to HF45: no table -> immediate drop; a settled table -> immediate parse; a pending source WITHOUT whenSettled -> immediate (the contract is the pair); receipts say released_by=no-derivation, held_ms 0', () => {
    const a = fakeClient()
    installDeclareCommandsBoundary(a, { log: () => {} })
    assert.strictEqual(a.deserializer.parsePacketBuffer(FRAME).data.name, 'declare_commands_dropped')
    assert.strictEqual(a._hf45DeclareCommandsBoundary.held, 0); assert.strictEqual(a.minepalCommandTree.held_ms, 0); assert.strictEqual(a.minepalCommandTree.released_by, 'no-derivation'); assert.deepStrictEqual(a.delivered, [])
    const b = fakeClient()
    installDeclareCommandsBoundary(b, { log: () => {} })
    b.minepalCommandArgumentTypes = { derived: true, source: 'neoforge-frozen-registry', registrySize: 64, extension: MODDED_EXT, receipt: { abstains: [] }, pendingSource: null, whenSettled: null }
    const out = b.deserializer.parsePacketBuffer(FRAME)
    assert.strictEqual(out.data.name, 'declare_commands'); assert.strictEqual(out.data.params.nodes.length, 41)
    assert.strictEqual(b._hf45DeclareCommandsBoundary.held, 0); assert.strictEqual(b.minepalCommandTree.released_by, 'no-derivation'); assert.deepStrictEqual(b.delivered, [])
    const d = fakeClient()
    installDeclareCommandsBoundary(d, { log: () => {} })
    d.minepalCommandArgumentTypes = { derived: false, pendingSource: 'forge-registry-snapshot' }
    assert.strictEqual(d.deserializer.parsePacketBuffer(FRAME).data.name, 'declare_commands_dropped'); assert.strictEqual(d._hf45DeclareCommandsBoundary.held, 0)
  })

  it('a second copy of the tree while the first waits supersedes it (the newest frame is parsed once at release, counted); other packets pass through the whole time', () => {
    const c = fakeClient()
    installDeclareCommandsBoundary(c, { log: () => {} })
    const table = pendingTable()
    c.minepalCommandArgumentTypes = table
    c.deserializer.parsePacketBuffer(Buffer.concat([FRAME.subarray(0, 1), Buffer.from([0x00])])) // a truncated copy first
    c.deserializer.parsePacketBuffer(Buffer.from([0x27, 0x00]))
    const second = c.deserializer.parsePacketBuffer(FRAME)
    assert.strictEqual(second.data.name, 'declare_commands_held'); assert.strictEqual(second.data.params.superseded, 1)
    assert.strictEqual(c.passthrough, 1); assert.strictEqual(c._hf45DeclareCommandsBoundary.held, 1)
    table.settle(MODDED_EXT)
    assert.strictEqual(c.delivered.length, 1); assert.strictEqual(c.delivered[0].data.name, 'declare_commands'); assert.strictEqual(c.delivered[0].data.params.nodes.length, 41)
    assert.strictEqual(c._hf45DeclareCommandsBoundary.frames, 1)
  })

  it('settled inside the hold call (whenSettled runs the callback at once): the frame is parsed in place and returned, nothing is delivered twice', () => {
    const c = fakeClient()
    installDeclareCommandsBoundary(c, { log: () => {} })
    c.minepalCommandArgumentTypes = { derived: false, pendingSource: 'forge-registry-snapshot', whenSettled: (cb) => { c.minepalCommandArgumentTypes.derived = true; c.minepalCommandArgumentTypes.extension = MODDED_EXT; c.minepalCommandArgumentTypes.source = 'forge-registry-snapshot'; cb() } }
    const out = c.deserializer.parsePacketBuffer(FRAME)
    assert.strictEqual(out.data.name, 'declare_commands'); assert.strictEqual(out.data.params.nodes.length, 41)
    assert.strictEqual(c.minepalCommandTree.released_by, 'scan-settled'); assert.deepStrictEqual(c.delivered, []); assert.strictEqual(c._hf45DeclareCommandsBoundary.hold, null)
  })

  it('the client left play before the release (nmp swapped the deserializer): the stale frame is not delivered into the wrong state, counted as holdLost, logged', () => {
    const c = fakeClient()
    const logs = []
    installDeclareCommandsBoundary(c, { log: (m) => logs.push(m) })
    const table = pendingTable()
    c.minepalCommandArgumentTypes = table
    c.deserializer.parsePacketBuffer(FRAME)
    const old = c.deserializer
    c.state = 'configuration'; c.deserializer = new EventEmitter()
    table.settle(MODDED_EXT)
    assert.strictEqual(c._hf45DeclareCommandsBoundary.holdLost, 1); assert.strictEqual(c._hf45DeclareCommandsBoundary.frames, 0)
    assert.deepStrictEqual(c.delivered, []); assert.strictEqual(c.minepalCommandTree, undefined)
    assert.ok(/left play/.test(logs[1]), logs[1]); assert.strictEqual(old.listenerCount('data'), 1)
  })

  it('r2 HIGH — a play RE-ENTRY while the frame waits (configuration state, a new deserializer, play again): the stale hold is dropped on leaving play (holdLost 1, timer cleared, logged), the fresh tree on the NEW deserializer is held on its own and delivered EXACTLY ONCE at the settle (41/41), never counted as a re-sent copy', async () => {
    const c = fakeClient()
    const logs = []
    installDeclareCommandsBoundary(c, { log: (m) => logs.push(m) })
    const table = pendingTable()
    c.minepalCommandArgumentTypes = table
    const des1 = c.deserializer
    c.deserializer.parsePacketBuffer(FRAME)
    const st = c._hf45DeclareCommandsBoundary
    const h1 = st.hold
    assert.ok(h1 && h1.des === des1 && h1.timer)
    c.state = 'configuration'; c.emit('state', 'configuration', 'play')
    assert.strictEqual(st.hold, null); assert.strictEqual(st.holdLost, 1); assert.ok(/left play \(state configuration\)/.test(logs[1]), logs[1])
    const des2 = new EventEmitter()
    des2.parsePacketBuffer = () => { throw new Error('should not reach the inner parser') }
    c.deserializer = des2; c.state = 'play'; c.emit('state', 'play', 'configuration')
    des2.on('data', (p) => c.delivered.push(p))
    const r2 = des2.parsePacketBuffer(FRAME)
    assert.strictEqual(r2.data.name, 'declare_commands_held'); assert.strictEqual(r2.data.params.superseded, undefined)
    assert.ok(st.hold && st.hold.des === des2 && st.hold !== h1); assert.strictEqual(st.held, 2)
    table.settle(MODDED_EXT)
    await sleep(5)
    assert.strictEqual(c.delivered.length, 1); assert.strictEqual(c.delivered[0].data.name, 'declare_commands')
    assert.strictEqual(c.minepalCommandTree.nodes_read, 41); assert.strictEqual(c.minepalCommandTree.nodes_declared, 41); assert.strictEqual(c.minepalCommandTree.released_by, 'scan-settled')
    assert.strictEqual(st.frames, 1); assert.strictEqual(st.parsed, 1); assert.strictEqual(st.holdLost, 1); assert.strictEqual(st.hold, null)
    assert.strictEqual(des1.listenerCount('data'), 1) // no delivery on the old deserializer
  })

  it('r2 HIGH — the same re-entry WITHOUT a state event (the deserializer swapped under the hold): the frame on the new deserializer is not mistaken for a re-sent copy — the stale hold is dropped at parse time and the fresh frame holds and delivers once', async () => {
    const c = fakeClient()
    const logs = []
    installDeclareCommandsBoundary(c, { log: (m) => logs.push(m) })
    const table = pendingTable()
    c.minepalCommandArgumentTypes = table
    c.deserializer.parsePacketBuffer(FRAME)
    const st = c._hf45DeclareCommandsBoundary
    const des2 = new EventEmitter()
    des2.parsePacketBuffer = () => { throw new Error('should not reach the inner parser') }
    c.deserializer = des2; c.emit('state', 'play', 'play')
    des2.on('data', (p) => c.delivered.push(p))
    const r2 = des2.parsePacketBuffer(FRAME)
    assert.strictEqual(r2.data.name, 'declare_commands_held'); assert.strictEqual(r2.data.params.superseded, undefined)
    assert.strictEqual(st.holdLost, 1); assert.ok(/re-entered play on a new deserializer/.test(logs[1]), logs[1])
    table.settle(MODDED_EXT)
    await sleep(5)
    assert.strictEqual(c.delivered.length, 1); assert.strictEqual(c.delivered[0].data.name, 'declare_commands'); assert.strictEqual(st.parsed, 1)
  })

  it('r2 MED — the client ENDS while the frame waits: the hold is dropped at once (timer cleared, holdLost 1, logged), nothing is parsed or delivered into the ended client at the budget or at a late settle', async () => {
    const c = fakeClient()
    const logs = []
    installDeclareCommandsBoundary(c, { log: (m) => logs.push(m), holdMs: 40 })
    const table = pendingTable()
    c.minepalCommandArgumentTypes = table
    c.deserializer.parsePacketBuffer(FRAME)
    const st = c._hf45DeclareCommandsBoundary
    const h = st.hold
    c.emit('end')
    assert.strictEqual(st.hold, null); assert.strictEqual(st.holdLost, 1); assert.ok(/client ended while it waited/.test(logs[1]), logs[1])
    assert.strictEqual(typeof h.timer.hasRef === 'function' ? h.timer.hasRef() : false, false)
    await sleep(80)
    table.settle(MODDED_EXT)
    await sleep(5)
    assert.deepStrictEqual(c.delivered, []); assert.strictEqual(st.frames, 0); assert.strictEqual(c.minepalCommandTree, undefined)
    assert.strictEqual(logs.length, 2)
  })
})

describe('the play command tree on Minecraft 26.4', function () {
  // The argument and suggestion ids are assigned by this connection, independently
  // of the vanilla registry. The integer has both bounds and two literal suggestions.
  const registries = { arguments: { 'minecraft:integer': 9 }, suggestions: { 'minecraft:literal': 7 } }
  const argument = Buffer.from('11020001011600016e0903000000010000000907020161016200', 'hex')
  const root = Buffer.from('1101000000', 'hex')

  const { snapshotList } = require('minecraft-protocol/src/client/parseCommandLine')

  function enterPlay (version, commandRegistries) {
    const client = new EventEmitter()
    client.state = 'configuration'
    client.version = version
    client.logs = []
    client.stops = []
    require('../src/client/tolerantPlayParser')(client, { onPlayTableMismatch: fact => client.stops.push(fact) })
    installDeclareCommandsBoundary(client, { log: (m) => client.logs.push(m) })
    client.deserializer = require('minecraft-protocol').createDeserializer({ version, state: 'play', isServer: false, commandRegistries })
    client.state = 'play'
    client.emit('state', client.state)
    return client
  }

  function readCommandTree (client, frame) {
    const out = client.deserializer.parsePacketBuffer(frame)
    assert.strictEqual(out.data.name, 'declare_commands')
    assert.ok(snapshotList(out.data.params), 'the wire reader must produce a command list')
    return out
  }

  it('drops a literal at root index 1 and reads a real root at index 1 on 26.4', () => {
    const client = enterPlay('26.4')
    const drops = []
    client.on('command_tree_dropped', receipt => drops.push(receipt))

    // Both frames describe a root with one literal child, and select index 1.
    // In the first the literal is second. In the next the root is second.
    const invalid = Buffer.from('11020001010100017801', 'hex')
    const out = client.deserializer.parsePacketBuffer(invalid)
    assert.strictEqual(out.data.name, 'declare_commands_dropped')
    const receipt = client.minepalCommandTree
    assert.strictEqual(out.data.params, receipt)
    assert.strictEqual(drops.length, 1)
    assert.strictEqual(drops[0], receipt)
    assert.strictEqual(receipt.dropped, true)
    assert.strictEqual(receipt.structure, 'root-not-root:1')
    assert.deepStrictEqual([receipt.frame_bytes, receipt.bytes_unconsumed], [invalid.length, 0])

    const valid = Buffer.from('11020100017800010001', 'hex')
    const tree = readCommandTree(client, valid)
    assert.strictEqual(tree.metadata.size, valid.length)
    assert.strictEqual(tree.data.params.rootIndex, 1)
    assert.strictEqual(tree.data.params.nodes[1].flags.command_node_type, 0)
    assert.deepStrictEqual(tree.data.params.nodes[1].children, [0])
    assert.deepStrictEqual(client.stops, [])
  })

  it('reads the five-byte 26.4 play frame as one root', () => {
    const client = enterPlay('26.4')
    const out = readCommandTree(client, root)
    assert.strictEqual(out.data.params.rootIndex, 0)
    assert.strictEqual(out.data.params.nodes.length, 1)
    assert.strictEqual(out.data.params.nodes[0].flags.command_node_type, 0)
    assert.deepStrictEqual(out.data.params.nodes[0].children, [])
    assert.strictEqual(client.minepalCommandTree.bytes_unconsumed, 0)
    assert.strictEqual(out.metadata.size, 5)
  })

  it('reads the registered 26.4 integer, its bounds and literal suggestions through the last byte', () => {
    const client = enterPlay('26.4', registries)
    const out = readCommandTree(client, argument)
    assert.strictEqual(out.data.params.rootIndex, 0)
    assert.deepStrictEqual(out.data.params.nodes[0].children, [1])
    assert.deepStrictEqual(out.data.params.nodes[1].extraNodeData, {
      name: 'n',
      parser: 'minecraft:integer',
      properties: { flags: { unused: 0, max_present: 1, min_present: 1 }, min: 1, max: 9 },
      suggestionType: { type: 'minecraft:literal', literals: ['a', 'b'] }
    })
    const receipt = client.minepalCommandTree
    assert.deepStrictEqual(receipt.parsers_seen, { 'minecraft:integer': 1 })
    assert.deepStrictEqual([receipt.nodes_declared, receipt.nodes_read, receipt.root_index], [2, 2, 0])
    assert.deepStrictEqual([out.metadata.size, receipt.frame_bytes, receipt.bytes_total, receipt.bytes_unconsumed], [26, 26, 25, 0])
  })

  it('drops a 26.4 tree with an out-of-range child and delivers the existing receipt once', () => {
    const client = enterPlay('26.4')
    const drops = []
    client.on('command_tree_dropped', (receipt) => drops.push(receipt))
    const out = client.deserializer.parsePacketBuffer(Buffer.from('110100010100', 'hex'))
    const receipt = client.minepalCommandTree
    assert.strictEqual(out.data.name, 'declare_commands_dropped')
    assert.strictEqual(out.data.params, receipt)
    assert.deepStrictEqual(drops, [receipt])
    assert.strictEqual(receipt.dropped, true)
    assert.strictEqual(receipt.structure, 'node-0-child-out-of-range:1')
    assert.deepStrictEqual([receipt.frame_bytes, receipt.bytes_unconsumed, receipt.root_index], [6, 0, 0])
    assert.ok(client.logs.some(line => line.includes('declare_commands DROPPED')))
    assert.deepStrictEqual(client.stops, [])
    readCommandTree(client, root)
  })

  it('drops trailing bytes, missing bytes, an invalid root or redirect, and unknown registry ids on 26.4', () => {
    const client = enterPlay('26.4', registries)
    for (const [frame, field, expected] of [
      [Buffer.concat([root, Buffer.from([0])]), 'bytes_unconsumed', 1],
      [root.subarray(0, -1), 'error', /read-failed/],
      [Buffer.from('1101000001', 'hex'), 'structure', 'root-index-out-of-range:1/1'],
      [Buffer.from('110108000100', 'hex'), 'structure', 'node-0-redirect-out-of-range:1'],
      [Buffer.from('11010200016eff0100', 'hex'), 'error', /argument type/]
    ]) {
      const out = client.deserializer.parsePacketBuffer(frame)
      assert.strictEqual(out.data.name, 'declare_commands_dropped')
      const actual = out.data.params[field]
      if (expected instanceof RegExp) assert.match(actual, expected)
      else assert.strictEqual(actual, expected)
    }
    assert.deepStrictEqual(client.stops, [])
    readCommandTree(client, root)
  })

  it('interleaves 26.3 and 26.4 play readers and keeps each connection’s command registry', () => {
    const first = enterPlay('26.4', registries)
    const older = enterPlay('26.3')
    const other = enterPlay('26.4', { arguments: {}, suggestions: {} })
    const olderRoot = Buffer.from([require('../src/client/declareCommandsBoundary').declareCommandsId('26.3'), 1, 0, 0, 0])
    readCommandTree(first, argument)
    assert.strictEqual(older.deserializer.parsePacketBuffer(olderRoot).data.name, 'declare_commands')
    assert.strictEqual(other.deserializer.parsePacketBuffer(argument).data.name, 'declare_commands_dropped')
    readCommandTree(first, argument)
  })

  // The frames below are written by hand, node by node, and decoded by the real boundary.
  const varint = (n) => { const out = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b) } while (n); return out }
  // One 26.4 node: kind 0 the root, 1 a literal, 2 an argument (written as a registered
  // minecraft:message, id 5), 3 the unused fourth kind. flags: 0x04 executable, 0x10 suggestions.
  function node (kind, children = [], redirect, name = 'a', flags = 0) {
    const text = Buffer.from(name, 'utf8')
    return [kind | flags | (redirect === undefined ? 0 : 0x08), ...varint(children.length), ...children.flatMap(varint),
      ...(redirect === undefined ? [] : varint(redirect)),
      ...(kind === 1 || kind === 2 ? [...varint(text.length), ...text] : []),
      ...(kind === 2 ? [5, ...(flags & 0x10 ? [3] : [])] : [])]
  }
  const frameOf = (nodes, rootIndex = 0) => Buffer.from([0x11, ...varint(nodes.length), ...nodes.flat(), ...varint(rootIndex)])
  const carried = { arguments: { 'minecraft:message': 5 }, suggestions: { 'minecraft:ask_server': 3 } }

  it('uses only the current connection’s argument and suggestion registries on 26.4.1', () => {
    const id = require('../src/client/declareCommandsBoundary').declareCommandsId('26.4.1')
    assert.ok(Number.isInteger(id))
    const frame = Buffer.from([...varint(id), ...argument.subarray(1)])
    const client = enterPlay('26.4.1', registries)
    const other = enterPlay('26.4.1', { arguments: {}, suggestions: {} })
    const out = readCommandTree(client, frame)
    const data = out.data.params.nodes[1].extraNodeData
    assert.strictEqual(data.parser, 'minecraft:integer')
    assert.deepStrictEqual(data.suggestionType, { type: 'minecraft:literal', literals: ['a', 'b'] })
    assert.strictEqual(client.minepalCommandTree.bytes_unconsumed, 0)
    assert.strictEqual(other.deserializer.parsePacketBuffer(frame).data.name, 'declare_commands_dropped')
  })

  // A dropped tree costs the existing receipt, delivered once, and never the connection.
  function dropOf (client, frame) {
    const drops = []
    const listen = receipt => drops.push(receipt)
    client.on('command_tree_dropped', listen)
    const out = client.deserializer.parsePacketBuffer(frame)
    client.removeListener('command_tree_dropped', listen)
    assert.strictEqual(out.data.name, 'declare_commands_dropped')
    const receipt = client.minepalCommandTree
    assert.strictEqual(out.data.params, receipt)
    assert.strictEqual(drops.length, 1)
    assert.strictEqual(drops[0], receipt)
    assert.strictEqual(receipt.dropped, true)
    assert.deepStrictEqual([receipt.frame_bytes, receipt.bytes_unconsumed, receipt.error], [frame.length, 0, null])
    assert.deepStrictEqual(client.stops, [])
    return receipt
  }

  it('drops a 26.4 tree that holds a node of the unused fourth kind below the root: no command list, one receipt, one event', () => {
    const client = enterPlay('26.4')
    // A root with one child of kind 3: every index is in range and the root is a root,
    // yet the wire reader lists nothing for this tree.
    const frame = Buffer.from('1102000101030000', 'hex')
    assert.deepStrictEqual(frameOf([node(0, [1]), node(3)]), frame)
    const receipt = dropOf(client, frame)
    assert.strictEqual(receipt.structure, 'no-command-list')
    assert.deepStrictEqual([receipt.nodes_declared, receipt.nodes_read, receipt.root_index], [2, 2, 0])
    assert.ok(client.logs.some(line => line.includes('declare_commands DROPPED') && line.includes('structure no-command-list')))
    readCommandTree(client, root)
  })

  it('still reads the real server trees and the pinned 26.4 frames, and the wire reader lists each', () => {
    // The two captured trees, each on its own version through the older road.
    const real = []
    for (const [file, version, extension, count] of [
      ['hf48p2-declare-commands-vanilla-1.20.1.hex', '1.20.1', null, 20],
      ['hf45-declare-commands-neoforge-26.2.hex', '26.2', MODDED_EXT, 41]
    ]) {
      const client = fakeClient(version)
      installDeclareCommandsBoundary(client, { log: () => {} })
      if (extension) client.minepalCommandArgumentTypes = { derived: true, source: 'neoforge-frozen-registry', registrySize: 64, extension, receipt: { abstains: [] }, pendingSource: null, whenSettled: null }
      const out = client.deserializer.parsePacketBuffer(Buffer.from(fs.readFileSync(path.join(__dirname, 'fixtures', file), 'utf8').trim(), 'hex'))
      assert.strictEqual(out.data.name, 'declare_commands', file)
      assert.strictEqual(out.data.params.nodes.length, count)
      assert.ok(snapshotList(out.data.params), `${file}: the wire reader must produce a command list`)
      real.push(out.data.params)
    }
    // The same two trees carried onto a 26.4 frame: kinds, children, redirects, flags and names as
    // captured; every argument is written as a registered minecraft:message, because the 26.4
    // writer holds no codec for the older properties.
    const shape = tree => tree.nodes.map(n => [n.flags.command_node_type, n.children, n.redirectNode, n.extraNodeData?.name])
    const client = enterPlay('26.4', carried)
    for (const tree of real) {
      const frame = frameOf(tree.nodes.map(n => node(n.flags.command_node_type, n.children, n.redirectNode, n.extraNodeData?.name,
        (n.flags.has_command ? 0x04 : 0) | (n.flags.has_custom_suggestions ? 0x10 : 0))), tree.rootIndex)
      const out = readCommandTree(client, frame)
      assert.deepStrictEqual(shape(out.data.params), shape(tree))
      assert.strictEqual(client.minepalCommandTree.bytes_unconsumed, 0)
    }
    const pinned = enterPlay('26.4', registries)
    for (const frame of [root, argument, Buffer.from('11020100017800010001', 'hex')]) {
      assert.strictEqual(readCommandTree(pinned, frame).metadata.size, frame.length)
    }
  })

  it('keeps today’s words for a redirect cycle and a child cycle on 26.4', () => {
    const client = enterPlay('26.4')
    assert.strictEqual(dropOf(client, frameOf([node(0, [1]), node(1, [], 1)])).structure, 'redirect-cycle:1')
    assert.strictEqual(dropOf(client, frameOf([node(0, [1]), node(1, [2]), node(1, [1])])).structure, 'child-cycle:0,1,2')
    readCommandTree(client, root)
  })

  it('reads a 26.4 tree of 1,000,000 walk steps and drops one of 1,000,001: nodes that each list their one child twice', () => {
    const client = enterPlay('26.4')
    // Nodes 1 to 18 are a ladder: the root lists node 1 twice and each node lists the next one
    // twice, so a walk without memory visits node i 2^i times: 524,286 visits. Node 19 hangs under
    // every ladder node whose bit is set in the 475,714 that are left, and is visited that often:
    // 1,000,000 visits in all. One more leaf under the root is visit 1,000,001.
    const tree = (oneMore) => {
      const rest = 1000000 - (2 ** 19 - 2)
      const under = i => (rest >> i) & 1 ? [19] : []
      const nodes = [node(0, [1, 1, ...under(0), ...(oneMore ? [20] : [])])]
      for (let i = 1; i <= 18; i++) nodes.push(node(1, [...(i < 18 ? [i + 1, i + 1] : []), ...under(i)]))
      nodes.push(node(1))
      if (oneMore) nodes.push(node(1))
      return frameOf(nodes)
    }
    readCommandTree(client, tree(false))
    assert.strictEqual(dropOf(client, tree(true)).structure, 'too-many-walk-steps')
    // 173 bytes, 28 levels of one child listed twice: 536,870,910 visits for the wire's walk.
    const doubled = frameOf([node(0, [1, 1]), ...Array.from({ length: 27 }, (_, i) => node(1, [i + 2, i + 2])), node(1)])
    assert.strictEqual(doubled.length, 173)
    assert.strictEqual(dropOf(client, doubled).structure, 'too-many-walk-steps')
    readCommandTree(client, root)
  })

  it('reads a 26.4 redirect chain of 256 hops and drops one of 257', () => {
    const client = enterPlay('26.4')
    // Node 1 hangs under the root. Each node redirects to the next one and the last redirects nowhere.
    const chain = hops => frameOf([node(0, [1]), ...Array.from({ length: hops }, (_, i) => node(1, [], i + 2)), node(1)])
    readCommandTree(client, chain(256))
    assert.strictEqual(dropOf(client, chain(257)).structure, 'redirect-chain-too-long')
    readCommandTree(client, root)
  })

  it('reads a 26.4 child chain 256 deep and drops one 257 deep', () => {
    const client = enterPlay('26.4')
    // The root, then one node under the other: the last node is that many steps below the root.
    const chain = depth => frameOf([node(0, [1]), ...Array.from({ length: depth - 1 }, (_, i) => node(1, [i + 2])), node(1)])
    readCommandTree(client, chain(256))
    assert.strictEqual(dropOf(client, chain(257)).structure, 'too-tall')
    readCommandTree(client, root)
  })

  it('drops a 26.4 tree with a long chain beside or below a cycle by the chain’s word, and keeps the cycle’s word above one', () => {
    const client = enterPlay('26.4')
    const redirects = hops => [node(0, [1]), ...Array.from({ length: hops }, (_, i) => node(1, [], i + 2)), node(1)]
    const children = depth => [node(0, [1]), ...Array.from({ length: depth - 1 }, (_, i) => node(1, [i + 2])), node(1)]
    // beside the chain: one node that redirects to itself, or one that lists itself as its child
    assert.strictEqual(dropOf(client, frameOf([...redirects(12000), node(1, [], 12002)])).structure, 'redirect-chain-too-long')
    assert.strictEqual(dropOf(client, frameOf([...redirects(12000), node(1, [12002])])).structure, 'redirect-chain-too-long')
    assert.strictEqual(dropOf(client, frameOf([...children(12000), node(1, [12001])])).structure, 'too-tall')
    // below a cycle: the last node lists itself and the head of the chain
    assert.strictEqual(dropOf(client, frameOf([...children(12000), node(1, [12001, 1])])).structure, 'too-tall')
    // above a cycle: the chain's last node lists itself, so no node can be peeled and the cycle's word stays
    const above = children(12000)
    above[12000] = node(1, [12000])
    assert.match(dropOf(client, frameOf(above)).structure, /^child-cycle:0,1,2,3,4,5,6,7$/)
    readCommandTree(client, root)
  })

  // The step bound is judged only on a tree the measuring pass ordered whole. The titles below
  // pin the other half: a tree the pass could not order never reaches the listener.
  const { measureCommandTree, COMMAND_TREE_BOUNDS } = require('../src/client/commandTreeParser')
  // One tree written once: k the kind, ch the children, rd the redirect target. The frame goes
  // through the real boundary; the measuring pass is asked about the same links.
  const frameOfShape = (shape, rootIndex = 0) => frameOf(shape.map(s => node(s.k, s.ch, s.rd)), rootIndex)
  const measureOfShape = (shape, rootIndex = 0) => measureCommandTree(shape.map(s => ({ children: s.ch, redirectNode: s.rd })), rootIndex)

  // The wire's real chat listener on the same stub client, fed as the wire feeds it: every frame
  // the boundary has judged is emitted by its packet's name. passed counts the trees that were
  // handed on, visits each read of a node's child list by whatever listens for such a tree.
  function wire (client) {
    client.passed = 0
    client.visits = 0
    client.ended = 0
    client.write = () => {}
    client.end = () => { client.ended++ }
    client.on('error', () => {})
    client.on('declare_commands', packet => {
      client.passed++
      for (const entry of packet.nodes) {
        const children = entry.children
        Object.defineProperty(entry, 'children', { get () { client.visits++; return children }, enumerable: true, configurable: true })
      }
    })
    require('minecraft-protocol/src/client/chat')(client, {})
    const parse = client.deserializer.parsePacketBuffer
    client.deserializer.parsePacketBuffer = frame => {
      const out = parse(frame)
      client.emit(out.data.name, out.data.params)
      return out
    }
    return client
  }

  it('drops a 26.4 tree whose doubled ramp is past the step bound beside a redirect loop or a child loop by the loop’s word: the listener visits nothing and the client is not ended', () => {
    const client = wire(enterPlay('26.4'))
    // The ramp: 28 levels of one child listed twice, 536,870,910 visits for a walk without
    // memory where the bound is 1,000,000, and only 28 high. Alone it is dropped by the steps' word.
    const ramp = () => [{ k: 0, ch: [1, 1] }, ...Array.from({ length: 27 }, (_, i) => ({ k: 1, ch: [i + 2, i + 2] })), { k: 1, ch: [] }]
    assert.strictEqual(measureOfShape(ramp()).ordered, true)
    assert.strictEqual(dropOf(client, frameOfShape(ramp())).structure, 'too-many-walk-steps')
    // A loop (node 29, or nodes 29 and 30) stops the pass from ordering the tree whole, so the
    // steps are not judged. validateStructure's peel then names the nodes no pass can take off.
    // Each loop once beside the ramp and once hung under the root.
    const loops = [
      ['a node that redirects to itself', [{ k: 1, ch: [], rd: 29 }], 'redirect-cycle:29', 'redirect-cycle:29'],
      ['two nodes that redirect to each other', [{ k: 1, ch: [], rd: 30 }, { k: 1, ch: [], rd: 29 }], 'redirect-cycle:29,30', 'redirect-cycle:29,30'],
      ['a node that lists itself as its child', [{ k: 1, ch: [29] }], 'child-cycle:29', 'child-cycle:0,29'],
      ['two nodes that list each other', [{ k: 1, ch: [30] }, { k: 1, ch: [29] }], 'child-cycle:29,30', 'child-cycle:0,29,30']
    ]
    for (const [what, loop, beside, under] of loops) {
      for (const hung of [false, true]) {
        const shape = [...ramp(), ...loop]
        if (hung) shape[0] = { k: 0, ch: [1, 1, 29] }
        const label = `${what}, ${hung ? 'under the root' : 'beside the ramp'}`
        const measure = measureOfShape(shape)
        assert.strictEqual(measure.ordered, false, label)
        assert.ok(measure.walkSteps > COMMAND_TREE_BOUNDS.walkSteps && measure.height <= COMMAND_TREE_BOUNDS.height, label)
        assert.strictEqual(dropOf(client, frameOfShape(shape)).structure, hung ? under : beside, label)
        assert.deepStrictEqual([client.passed, client.visits, client.ended], [0, 0, 0], label)
      }
    }
    // The counters do count: a tree that is read is passed on and its child lists are read.
    readCommandTree(client, root)
    assert.strictEqual(client.passed, 1)
    assert.ok(client.visits > 0)
    assert.strictEqual(client.ended, 0)
  })

  it('never passes on a 26.4 tree the measuring pass could not order: 20,000 generated trees whose child and redirect links include loops', function () {
    this.timeout(120000)
    const client = wire(enterPlay('26.4', carried))
    // mulberry32 from a fixed seed: the same 20,000 trees in every run.
    let seed = 0x2604c0de
    const random = () => {
      seed = (seed + 0x6D2B79F5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const pick = n => Math.floor(random() * n)
    // 1 to 8 nodes, node 0 a root, the others literals or arguments, up to three child links
    // each (a child may be listed twice) and sometimes a redirect. In a tangled tree a link
    // may point at any node, itself included; otherwise only at a later node, which cannot loop.
    const generate = () => {
      const count = 1 + pick(8)
      const tangled = random() < 0.6
      const target = i => tangled && random() < 0.3 ? pick(count) : i + 1 < count ? i + 1 + pick(count - i - 1) : undefined
      const shape = []
      for (let i = 0; i < count; i++) {
        const ch = []
        for (let links = pick(4); links > 0; links--) {
          const to = target(i)
          if (to !== undefined) ch.push(to)
        }
        shape.push({ k: i === 0 ? 0 : random() < 0.8 ? 1 : 2, ch, rd: random() < 0.25 ? target(i) : undefined })
      }
      return { shape, rootIndex: random() < 0.1 ? pick(count) : 0 }
    }
    // A loop found by a search of its own and not by a peel: a child path that comes back to
    // a node on it, or a redirect chain that takes more hops than there are nodes.
    const hasLoop = shape => {
      const state = new Uint8Array(shape.length)
      const down = i => {
        if (state[i] === 1) return true
        if (state[i] === 2) return false
        state[i] = 1
        for (const child of shape[i].ch) if (down(child)) return true
        state[i] = 2
        return false
      }
      for (let i = 0; i < shape.length; i++) if (down(i)) return true
      for (let i = 0; i < shape.length; i++) {
        let at = i
        for (let hops = 0; shape[at].rd !== undefined; hops++) {
          if (hops > shape.length) return true
          at = shape[at].rd
        }
      }
      return false
    }
    const seen = { trees: 0, notOrdered: 0, passedOn: 0, notOrderedAndPassedOn: [], notOrderedAndNotNamed: [] }
    for (let n = 0; n < 20000; n++) {
      const { shape, rootIndex } = generate()
      const measure = measureOfShape(shape, rootIndex)
      assert.strictEqual(measure.ordered, !hasLoop(shape), `tree ${n}: the pass orders a tree whole exactly when it has no loop`)
      const before = client.passed
      const out = client.deserializer.parsePacketBuffer(frameOfShape(shape, rootIndex))
      const passedOn = client.passed > before
      assert.strictEqual(passedOn, out.data.name === 'declare_commands', `tree ${n}`)
      seen.trees++
      if (passedOn) {
        seen.passedOn++
        assert.deepStrictEqual(measureCommandTree(out.data.params.nodes, out.data.params.rootIndex), measure, `tree ${n}: the decoded tree measures as its shape`)
      }
      if (!measure.ordered) {
        seen.notOrdered++
        if (passedOn) seen.notOrderedAndPassedOn.push(n)
        else if (!/^(redirect|child)-cycle:\d/.test(String(out.data.params.structure))) seen.notOrderedAndNotNamed.push(n)
      }
      client.logs.length = 0
    }
    assert.deepStrictEqual(seen, { trees: 20000, notOrdered: seen.notOrdered, passedOn: seen.passedOn, notOrderedAndPassedOn: [], notOrderedAndNotNamed: [] })
    // The family is not empty on either side: thousands of trees with a loop, thousands that are read.
    assert.ok(seen.notOrdered >= 5000, `trees the pass could not order: ${seen.notOrdered}`)
    assert.ok(seen.passedOn >= 2000, `trees passed on: ${seen.passedOn}`)
    assert.strictEqual(client.ended, 0)
  })
})
