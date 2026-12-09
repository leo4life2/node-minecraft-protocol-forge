'use strict'

// HF45 — the declare_commands (ClientboundCommandsPacket) reader that never
// trusts a misaligned frame. THE CLASS: a modded server numbers loader/mod
// command argument types AFTER the vanilla parser table (NeoForge 26.2.0.88:
// `/config showfile <mod: neoforge:modid> <type: neoforge:enum>` — enum
// serialises a UTF string property, the enum class name). minecraft-data's
// schema maps only the vanilla parser ids, so protodef's mapper leaves an
// unknown id numeric, the properties switch falls through to void, the rest
// of the frame is read misaligned WITHOUT any read error, and a garbage
// rootIndex (71 of 41 nodes) makes minecraft-protocol's chat.js reject the
// tree and END THE CLIENT 0.3 s after "joined the game".
//
// This module reads the frame node by node against minecraft-data's own
// command_node definition for the version, EXTENDED per client with the
// derived loader/mod parser table (commandArgumentTypeDerivation.js), and
// accounts for every byte: nodes declared vs read, bytes left unconsumed,
// parser ids the table does not know. The caller (declareCommandsBoundary)
// keeps a fully-consumed, structurally valid tree and drops anything else
// with that receipt — the tree is never guessed.
//
// PRIVACY: pure parsing of an in-memory frame; no network, no fs, no exec.

const compiled = new Map() // `${version}|${extensionKey}` -> compiled proto (or Error)

function extensionKey (extension) {
  const rows = (extension && extension.parsers) || []
  return rows.map((p) => `${p.id}=${p.name}:${JSON.stringify(p.fields || [])}`).join(',')
}

// Locate the parser mapper + properties switch inside a command_node type
// (minecraft-data 1.13 .. 26.x: extraNodeData switch, case "2" = argument).
function locateArgumentSchema (commandNode) {
  const fields = commandNode && commandNode[0] === 'container' ? commandNode[1] : null
  if (!fields) return null
  const extra = fields.find((f) => f.name === 'extraNodeData')
  const argCase = extra && extra.type && extra.type[1] && extra.type[1].fields && extra.type[1].fields['2']
  if (!argCase || argCase[0] !== 'container') return null
  const parser = argCase[1].find((f) => f.name === 'parser')
  const properties = argCase[1].find((f) => f.name === 'properties')
  if (!parser || !properties) return null
  const mapper = parser.type && parser.type[0] === 'mapper' ? parser.type[1] : null
  const sw = properties.type && properties.type[0] === 'switch' ? properties.type[1] : null
  if (!mapper || !sw) return null
  return { mapper, switch: sw, keyedByName: sw.compareTo === 'parser' }
}

/** The vanilla parser table of a version: [{id, name}] plus the max id, from minecraft-data. */
function vanillaParserTable (version) {
  const mcData = require('minecraft-data')(version)
  const schema = locateArgumentSchema(mcData.protocol.types.command_node)
  if (!schema) return null
  const rows = Object.entries(schema.mapper.mappings).map(([id, name]) => ({ id: Number(id), name }))
  return { rows, maxId: Math.max(...rows.map((r) => r.id)), names: new Set(rows.map((r) => r.name)), keyedByName: schema.keyedByName }
}

// Deep-copy the version's command_node and splice the extension in: mapper
// id -> name, properties[name] -> the derived layout (a container of the
// derived fields, or void when the serializer writes nothing).
function extendCommandNode (commandNode, extension) {
  const node = JSON.parse(JSON.stringify(commandNode))
  const schema = locateArgumentSchema(node)
  if (!schema) throw new Error('command_node schema shape not recognised (no parser mapper / properties switch)')
  for (const p of (extension && extension.parsers) || []) {
    if (!Number.isInteger(p.id) || typeof p.name !== 'string') continue
    schema.mapper.mappings[String(p.id)] = p.name
    const key = schema.keyedByName ? p.name : String(p.id)
    schema.switch.fields[key] = p.fields && p.fields.length ? ['container', p.fields.map((f) => ({ name: f.name, type: f.type }))] : 'void'
  }
  return node
}

function compileReader (version, extension) {
  const key = `${version}|${extensionKey(extension)}`
  if (compiled.has(key)) {
    const c = compiled.get(key)
    if (c instanceof Error) throw c
    return c
  }
  try {
    const mcData = require('minecraft-data')(version)
    const protocol = mcData.protocol
    const declare = protocol.play && protocol.play.toClient && protocol.play.toClient.types && protocol.play.toClient.types.packet_declare_commands
    if (!declare || !protocol.types.command_node) throw new Error(`no declare_commands schema for ${version}`)
    const mini = { types: { ...protocol.types, command_node: extendCommandNode(protocol.types.command_node, extension), packet_declare_commands: declare } }
    const { ProtoDefCompiler } = require('protodef').Compiler
    const nbt = require('prismarine-nbt')
    const minecraftTypes = require('minecraft-protocol/src/datatypes/compiler-minecraft')
    const compiler = new ProtoDefCompiler()
    compiler.addTypes(minecraftTypes)
    compiler.addProtocol(mini, [])
    nbt.addTypesToCompiler('big', compiler)
    const proto = compiler.compileProtoDefSync()
    compiled.set(key, proto)
    return proto
  } catch (err) {
    compiled.set(key, err)
    throw err
  }
}

function readVarInt (buffer, offset) {
  let result = 0; let shift = 0; let size = 0
  while (true) {
    if (offset + size >= buffer.length) throw new Error('varint runs past the buffer')
    const b = buffer[offset + size]; size++
    result |= (b & 0x7f) << shift; shift += 7
    if (!(b & 0x80)) break
    if (shift > 35) throw new Error('varint too long')
  }
  return { value: result >>> 0, size }
}

// Same acceptance as minecraft-protocol's chat.js validateCommandTree (a
// tree it would reject must never reach it) plus index-range checks.
function validateStructure (nodes, rootIndex) {
  if (!Array.isArray(nodes) || nodes.length === 0) return 'no-nodes'
  if (!Number.isInteger(rootIndex) || rootIndex < 0 || rootIndex >= nodes.length) return `root-index-out-of-range:${rootIndex}/${nodes.length}`
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    if (!n || !Array.isArray(n.children)) return `node-${i}-children-not-array`
    for (const c of n.children) if (!Number.isInteger(c) || c < 0 || c >= nodes.length) return `node-${i}-child-out-of-range:${c}`
    if (n.redirectNode !== undefined && (!Number.isInteger(n.redirectNode) || n.redirectNode < 0 || n.redirectNode >= nodes.length)) return `node-${i}-redirect-out-of-range:${n.redirectNode}`
  }
  let pending
  const canBuild = (i) => nodes[i].redirectNode === undefined || !pending.has(nodes[i].redirectNode)
  const canResolve = (i) => nodes[i].children.every((c) => !pending.has(c))
  for (const [label, validator] of [['redirect-cycle', canBuild], ['child-cycle', canResolve]]) {
    pending = new Set(nodes.keys())
    let progressed = true
    while (pending.size > 0 && progressed) {
      progressed = false
      for (const i of [...pending]) if (validator(i)) { pending.delete(i); progressed = true }
    }
    if (pending.size > 0) return `${label}:${[...pending].slice(0, 8).join(',')}`
  }
  return null
}

function treeReceipt (bodyBytes) {
  return {
    nodes_declared: null,
    nodes_read: 0,
    bytes_total: bodyBytes,
    bytes_unconsumed: bodyBytes,
    unknown_parser_ids: [],
    extended_parser_ids: [],
    parsers_seen: {},
    root_index: null,
    structure: null,
    error: null
  }
}

// A tree that is read on the 26.4 road reaches minecraft-protocol's chat.js. Its
// validator peels the nodes pass by pass (one pass for each link of the longest
// child path and of the longest redirect chain) and its walk then follows the
// children from the root with no memory of the nodes it has seen. These bounds
// keep that work small whatever the frame. A real server's tree is far below
// them (41 nodes: 4 high, a redirect chain of 1, 41 walk steps).
const COMMAND_TREE_BOUNDS = Object.freeze({ height: 256, redirectChain: 256, walkSteps: 1000000 })

// One linear pass over the decoded nodes, a peel from the leaves up, which is
// the way validateStructure and the wire's validator peel:
//   height         the child links on the longest child path
//   redirectChain  the hops on the longest redirect chain
//   walkSteps      the node visits of a walk without memory from the root's
//                  children: the sum, over the nodes, of the child paths that
//                  lead from the root to each
// Each count stops at its bound plus one, so the pass cannot grow with the
// numbers it counts. A node on a cycle, or one that leads into a cycle, is
// never peeled: ordered says whether every node was, and the height and the
// chain are those of the nodes that were, which is what the validators' own
// peels have to work through before they find the cycle. An index out of
// range gives null: validateStructure names that fault.
function measureCommandTree (nodes, rootIndex, bounds = COMMAND_TREE_BOUNDS) {
  const count = Array.isArray(nodes) ? nodes.length : 0
  const inRange = (i) => Number.isInteger(i) && i >= 0 && i < count
  if (!inRange(rootIndex)) return null
  const parentStart = new Int32Array(count + 1)
  const sourceStart = new Int32Array(count + 1)
  for (const node of nodes) {
    if (!node || !Array.isArray(node.children)) return null
    for (const child of node.children) {
      if (!inRange(child)) return null
      parentStart[child + 1]++
    }
    if (node.redirectNode !== undefined) {
      if (!inRange(node.redirectNode)) return null
      sourceStart[node.redirectNode + 1]++
    }
  }
  for (let i = 0; i < count; i++) {
    parentStart[i + 1] += parentStart[i]
    sourceStart[i + 1] += sourceStart[i]
  }
  // parents: one entry for each child link that points at a node; sources: the nodes that redirect to it
  const parents = new Int32Array(parentStart[count])
  const sources = new Int32Array(sourceStart[count])
  const parentNext = parentStart.slice(0, count)
  const sourceNext = sourceStart.slice(0, count)
  const open = new Int32Array(count)
  for (let i = 0; i < count; i++) {
    open[i] = nodes[i].children.length
    for (const child of nodes[i].children) parents[parentNext[child]++] = i
    if (nodes[i].redirectNode !== undefined) sources[sourceNext[nodes[i].redirectNode]++] = i
  }

  const below = new Int32Array(count)
  const steps = new Int32Array(count)
  let height = 0
  let queue = []
  for (let i = 0; i < count; i++) if (open[i] === 0) queue.push(i)
  for (let next = 0; next < queue.length; next++) {
    const index = queue[next]
    if (below[index] > height) height = below[index]
    for (let at = parentStart[index]; at < parentStart[index + 1]; at++) {
      const parent = parents[at]
      below[parent] = Math.max(below[parent], Math.min(below[index] + 1, bounds.height + 1))
      steps[parent] = Math.min(steps[parent] + 1 + steps[index], bounds.walkSteps + 1)
      if (--open[parent] === 0) queue.push(parent)
    }
  }
  let ordered = queue.length === count

  const hops = new Int32Array(count)
  let redirectChain = 0
  queue = []
  for (let i = 0; i < count; i++) if (nodes[i].redirectNode === undefined) queue.push(i)
  for (let next = 0; next < queue.length; next++) {
    const index = queue[next]
    if (hops[index] > redirectChain) redirectChain = hops[index]
    for (let at = sourceStart[index]; at < sourceStart[index + 1]; at++) {
      hops[sources[at]] = Math.min(hops[index] + 1, bounds.redirectChain + 1)
      queue.push(sources[at])
    }
  }
  if (queue.length < count) ordered = false
  return { height, redirectChain, walkSteps: steps[rootIndex], ordered }
}

// The steps are judged only on a tree that was ordered whole: one with a
// cycle is never read, and validateStructure names it.
function overCommandTreeBound (measure, bounds = COMMAND_TREE_BOUNDS) {
  if (!measure) return null
  if (measure.height > bounds.height) return 'too-tall'
  if (measure.redirectChain > bounds.redirectChain) return 'redirect-chain-too-long'
  if (measure.ordered && measure.walkSteps > bounds.walkSteps) return 'too-many-walk-steps'
  return null
}

// The play reader owns the negotiated argument and suggestion registries.
// Its size includes the packet id. Receipts count bytes in the body only.
function readNativeCommandTree (frame, idSize, deserializer) {
  const receipt = treeReceipt(frame.length - idSize)
  try {
    const count = readVarInt(frame, idSize)
    receipt.nodes_declared = count.value
    receipt.bytes_unconsumed -= count.size
    // The tolerant wrapper can pad metadata.size or signal a play-table mismatch
    // before login. Only the underlying codec reports what this tree consumed.
    const { data, metadata } = deserializer.proto.parsePacketBuffer(deserializer.mainType, frame)
    if (data.name !== 'declare_commands') throw new Error('expected declare_commands')
    const { nodes, rootIndex } = data.params
    receipt.nodes_read = nodes.length
    receipt.root_index = rootIndex
    receipt.bytes_unconsumed = frame.length - metadata.size
    for (const node of nodes) {
      const parser = node.extraNodeData?.parser
      if (parser !== undefined) receipt.parsers_seen[parser] = (receipt.parsers_seen[parser] || 0) + 1
    }
    if (receipt.nodes_read !== receipt.nodes_declared) throw new Error('command node count mismatch')
    // Measured before validateStructure: its own peel takes one pass for each
    // link of a chain. A frame with bytes left over never reaches it.
    if (receipt.bytes_unconsumed === 0) {
      const over = overCommandTreeBound(measureCommandTree(nodes, rootIndex))
      if (over) {
        receipt.structure = over
        return { ok: false, packet: null, receipt }
      }
    }
    const tree = checkedTree(data.params, receipt)
    if (tree.ok && nodes[rootIndex].flags.command_node_type !== 0) {
      receipt.structure = `root-not-root:${rootIndex}`
      return { ok: false, packet: null, receipt }
    }
    // The verdict is the wire reader's own rule, asked about the very object the
    // boundary hands on: a tree that reader lists nothing for is not "read".
    if (tree.ok && !require('minecraft-protocol/src/client/parseCommandLine').snapshotList(tree.packet)) {
      receipt.structure = 'no-command-list'
      return { ok: false, packet: null, receipt }
    }
    return tree
  } catch (err) {
    receipt.error = readFailure(err)
    return { ok: false, packet: null, receipt }
  }
}

function readFailure (err) {
  return `read-failed: ${err && err.message ? err.message.split('\n')[0].slice(0, 160) : String(err)}`
}

function checkedTree (packet, receipt) {
  if (receipt.unknown_parser_ids.length || receipt.bytes_unconsumed !== 0) {
    return { ok: false, packet: null, receipt }
  }
  receipt.structure = validateStructure(packet.nodes, packet.rootIndex)
  if (receipt.structure) return { ok: false, packet: null, receipt }
  return { ok: true, packet, receipt }
}

/**
 * Parse a declare_commands packet BODY (the frame after its packet id) with
 * exact byte accounting. Never throws: the receipt says what was read.
 *
 * @param {Buffer} body
 * @param {string} version minecraft-data version of this client
 * @param {object|null} extension { parsers: [{ id, name, fields: [{name,type}] }] } (derived per client; null = vanilla table only)
 * @returns {{ ok: boolean, packet: object|null, receipt: object }}
 */
function parseCommandTree (body, version, extension) {
  const receipt = treeReceipt(body.length)
  const known = new Map()
  for (const p of (extension && extension.parsers) || []) if (Number.isInteger(p.id)) known.set(p.id, p.name)
  let proto
  try { proto = compileReader(version, extension) } catch (err) {
    receipt.error = `schema-compile-failed: ${err.message}`
    return { ok: false, packet: null, receipt }
  }
  const nodes = []
  let offset = 0
  try {
    const count = readVarInt(body, 0); offset = count.size
    receipt.nodes_declared = count.value
    for (let i = 0; i < count.value; i++) {
      const r = proto.read(body, offset, 'command_node')
      offset += r.size
      nodes.push(r.value)
      receipt.nodes_read = i + 1
      const ex = r.value && r.value.extraNodeData
      if (ex && ex.parser !== undefined) {
        const parser = ex.parser
        const label = typeof parser === 'number' ? String(parser) : parser
        receipt.parsers_seen[label] = (receipt.parsers_seen[label] || 0) + 1
        if (typeof parser === 'number') {
          if (!receipt.unknown_parser_ids.includes(parser)) receipt.unknown_parser_ids.push(parser)
        } else if ([...known.values()].includes(parser)) {
          const id = [...known.entries()].find(([, n]) => n === parser)[0]
          if (!receipt.extended_parser_ids.includes(id)) receipt.extended_parser_ids.push(id)
        }
      }
    }
    const root = readVarInt(body, offset); offset += root.size
    receipt.root_index = root.value
  } catch (err) {
    receipt.error = readFailure(err)
    receipt.bytes_unconsumed = body.length - offset
    return { ok: false, packet: null, receipt }
  }
  receipt.bytes_unconsumed = body.length - offset
  return checkedTree({ nodes, rootIndex: receipt.root_index }, receipt)
}

module.exports = { parseCommandTree, readNativeCommandTree, measureCommandTree, COMMAND_TREE_BOUNDS, compileReader, extendCommandNode, vanillaParserTable, locateArgumentSchema, validateStructure, readVarInt }
