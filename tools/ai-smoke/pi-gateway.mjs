/* eslint-disable @typescript-eslint/explicit-function-return-type -- 临时协议测试网关，独立模拟各服务的线格式。 */
import { createServer } from 'node:http'
import { once } from 'node:events'
import { listenModel } from './model.mjs'

export const variants = [
  ['openai-completions', '/gateway/v1', '/chat/completions', 'authorization', '/models'],
  ['openai-responses', '/gateway/v1', '/responses', 'authorization', '/models'],
  ['anthropic-messages', '/gateway', '/v1/messages', 'x-api-key', '/v1/models'],
  [
    'google-generative-ai',
    '/gateway/v1beta',
    '/models/gemini-2.5-flash:streamGenerateContent',
    'x-goog-api-key',
    '/models'
  ],
  ['azure-openai-responses', '/gateway/openai/v1', '/responses', 'api-key', '/models'],
  ['mistral-conversations', '/gateway', '/v1/chat/completions', 'authorization', '/v1/models'],
  [
    'google-vertex',
    '/gateway/v1',
    '/publishers/google/models/gemini-2.5-flash:streamGenerateContent',
    'x-goog-api-key',
    null
  ],
  ['pi-messages', '/gateway/pi', '/messages', 'authorization', null]
]
export const fixtureModel = 'gemini-2.5-flash'
const id = 'call12345'
const usage = { input_tokens: 4, output_tokens: 2, total_tokens: 6 }

function respond(res, protocol, tool, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const event = (body, tag = '') =>
    res.write((tag ? 'event: ' + tag + '\n' : '') + 'data: ' + JSON.stringify(body) + '\n\n')
  const name = tool?.name
  const args = tool?.args
  const json = JSON.stringify(args)
  if (protocol.endsWith('-responses')) {
    let index = 0
    const emit = (type, data) => event({ type, sequence_number: index++, ...data }, type)
    const item = tool
      ? {
          type: 'function_call',
          id: 'fc_sample',
          call_id: id,
          name,
          arguments: '',
          status: 'in_progress'
        }
      : { type: 'message', id: 'msg_sample', role: 'assistant', content: [], status: 'in_progress' }
    emit('response.created', { response: { id: 'resp_local', status: 'in_progress', output: [] } })
    emit('response.output_item.added', { item, output_index: 0 })
    if (tool) {
      for (const delta of [json.slice(0, 3), json.slice(3)])
        emit('response.function_call_arguments.delta', { item_id: item.id, output_index: 0, delta })
      emit('response.function_call_arguments.done', {
        item_id: item.id,
        output_index: 0,
        arguments: json
      })
      item.arguments = json
    } else {
      emit('response.output_text.delta', {
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        delta: text
      })
      item.content.push({ type: 'output_text', text, annotations: [] })
    }
    item.status = 'completed'
    emit('response.output_item.done', { item, output_index: 0 })
    emit('response.completed', {
      response: { id: 'resp_local', output: [item], status: 'completed', usage }
    })
  } else if (protocol === 'anthropic-messages') {
    const emit = (type, data) => event({ type, ...data }, type)
    emit('message_start', {
      message: {
        id: 'msg_local',
        model: fixtureModel,
        type: 'message',
        role: 'assistant',
        content: [],
        stop_reason: null,
        usage
      }
    })
    emit('content_block_start', {
      index: 0,
      content_block: tool ? { type: 'tool_use', id, name, input: {} } : { type: 'text', text: '' }
    })
    if (tool) {
      for (const fragment of [json.slice(0, 2), json.slice(2)])
        emit('content_block_delta', {
          index: 0,
          delta: { type: 'input_json_delta', partial_json: fragment }
        })
    } else emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
    emit('content_block_stop', { index: 0 })
    emit('message_delta', {
      delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage
    })
    emit('message_stop', {})
  } else if (protocol.startsWith('google-')) {
    const part = tool ? { functionCall: { id, name, args } } : { text }
    event({
      candidates: [{ index: 0, content: { role: 'model', parts: [part] }, finishReason: 'STOP' }]
    })
  } else if (protocol === 'pi-messages') {
    event({ type: 'start' })
    if (tool) {
      event({ type: 'toolcall_start', contentIndex: 0, id, toolName: name })
      event({ type: 'toolcall_delta', contentIndex: 0, delta: json })
      event({
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { type: 'toolCall', name, id, arguments: args }
      })
    } else {
      event({ type: 'text_start', contentIndex: 0 })
      event({ type: 'text_delta', contentIndex: 0, delta: text })
      event({ type: 'text_end', contentIndex: 0, content: text })
    }
    event({
      type: 'done',
      reason: tool ? 'toolUse' : 'stop',
      usage: {
        input: 1,
        output: 2,
        totalTokens: 3,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      }
    })
  } else {
    const chunk = (delta, finish_reason = null) =>
      event({
        id: 'chatcmpl_local',
        object: 'chat.completion.chunk',
        model: fixtureModel,
        created: 1,
        choices: [{ index: 0, delta, finish_reason }]
      })
    chunk({ role: 'assistant' })
    chunk(
      tool
        ? { tool_calls: [{ id, index: 0, type: 'function', function: { name, arguments: json } }] }
        : { content: text }
    )
    chunk({}, tool ? 'tool_calls' : 'stop')
    res.write('data: [DONE]\n\n')
  }
  res.end()
}

export async function protocolServer() {
  const calls = []
  let selected = ''
  let reply = () => ({ text: 'OK' })
  const errors = []
  const server = createServer(async (req, res) => {
    try {
      let body = ''
      for await (const part of req) body += part
      const entry = {
        method: req.method,
        path: req.url,
        headers: req.headers,
        body: body ? JSON.parse(body) : null
      }
      calls.push(entry)
      if (req.method === 'GET') {
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify(
            selected.startsWith('google')
              ? { models: [{ name: 'models/' + fixtureModel }] }
              : { data: [{ id: fixtureModel }] }
          )
        )
        return
      }
      const { tool, text, status } = reply(entry, calls.length)
      if (status) {
        res.writeHead(status, { 'content-type': 'application/json', location: '/misdirected' })
        res.end(JSON.stringify({ error: { type: 'error', message: 'fixture-private' } }))
        return
      }
      respond(res, selected, tool, text ?? 'OK')
    } catch (error) {
      errors.push(error)
      res.destroy()
    }
  })
  const origin = await listenModel(server)
  return {
    origin,
    calls,
    select(protocol, handler) {
      calls.length = 0
      selected = protocol
      reply = handler
    },
    async close() {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
      if (errors.length) throw errors[0]
    }
  }
}
