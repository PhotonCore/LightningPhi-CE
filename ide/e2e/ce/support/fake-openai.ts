import * as http from 'http';
import { AddressInfo } from 'net';

export type Json = Record<string, any>;

export interface ToolCall { id?: string; name: string; args: Json }

/** One scripted model reply. */
export interface Turn {
    text?: string;
    tools?: ToolCall[];
    /** Wait this long before the first byte (latency injection). */
    delayMs?: number;
    /** Answer with this HTTP error instead of a completion. */
    error?: { status: number; message?: string };
    /** Accept the request and never answer (until the server is closed): exercises client-side timeouts and Stop. */
    hang?: boolean;
    /** Close the socket without a response. */
    drop?: boolean;
    /** Streamed tool_calls chunks carry `"content":""` too (as Volcano Ark does). */
    emptyContentWithTools?: boolean;
}

export interface FakeOpenAI {
    /** Base URL to enter as the endpoint ("http://127.0.0.1:PORT/v1"). */
    readonly url: string;
    readonly apiKey: string;
    /** Chat-completion request bodies in arrival order. */
    readonly requests: Json[];
    /** Requests the chat framework makes on its own (session naming): answered, not scripted. */
    readonly sideRequests: Json[];
    /** Authorization headers that arrived with chat requests. */
    readonly auth: string[];
    /** Peer addresses of every connection (zero-egress assertion: loopback only). */
    readonly peers: string[];
    /** Replace the script (also resets the request counter). */
    script(turns: Turn[]): void;
    close(): Promise<void>;
}

const chunk = (delta: Json, finish: string | null = null): string =>
    `data: ${JSON.stringify({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: 'fake', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/**
 * An OpenAI-compatible server for the Agent tests: loopback only, no real model, no real key.
 * The n-th chat request replays the n-th scripted turn; after the script is used up it answers "ok" with no tool call.
 * Requests with a wrong key get a 401, like the real API.
 */
export async function startFakeOpenAI(turns: Turn[] = [], apiKey = 'sk-fake-e2e'): Promise<FakeOpenAI> {
    let script = turns;
    let used = 0;
    const requests: Json[] = [];
    const sideRequests: Json[] = [];
    const auth: string[] = [];
    const peers: string[] = [];
    const sockets = new Set<import('net').Socket>();
    const server = http.createServer((req, res) => {
        peers.push(req.socket.remoteAddress ?? '');
        const body: Buffer[] = [];
        req.on('data', c => body.push(c));
        req.on('end', () => {
            const url = req.url ?? '';
            if (req.method === 'GET' && /\/models$/.test(url)) {
                res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'list', data: [{ id: 'fake', object: 'model', owned_by: 'e2e' }] }));
                return;
            }
            if (!/\/chat\/completions$/.test(url)) {
                res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: `no route ${url}` } }));
                return;
            }
            let parsed: Json = {};
            try { parsed = JSON.parse(Buffer.concat(body).toString()); } catch { /* keep empty */ }
            // Theia names a chat session with a side request to the same model; answer it without using up a scripted turn
            const side = JSON.stringify(parsed.messages ?? []).includes('Provide a short and descriptive name for the given AI chat conversation');
            if (side) {
                sideRequests.push(parsed);
                const body = { id: 'chatcmpl-fake', object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: 'E2E chat' }, finish_reason: 'stop' }] };
                if (parsed.stream === false) {
                    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
                } else {
                    res.writeHead(200, { 'content-type': 'text/event-stream' });
                    res.write(chunk({ role: 'assistant', content: 'E2E chat' }));
                    res.write(chunk({}, 'stop'));
                    res.end('data: [DONE]\n\n');
                }
                return;
            }
            requests.push(parsed);
            auth.push(String(req.headers.authorization ?? ''));
            if (req.headers.authorization !== `Bearer ${apiKey}`) {
                res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' } }));
                return;
            }
            const turn: Turn = script[used++] ?? { text: 'ok' };
            const reply = () => {
                if (turn.drop) {
                    req.socket.destroy();
                    return;
                }
                if (turn.hang) {
                    return;
                }
                if (turn.error) {
                    res.writeHead(turn.error.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: turn.error.message ?? `fake error ${turn.error.status}`, type: 'server_error' } }));
                    return;
                }
                const toolCalls = (turn.tools ?? []).map((t, i) => ({ index: i, id: t.id ?? `call_${used}_${i}`, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args) } }));
                if (parsed.stream === false) {
                    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
                        id: 'chatcmpl-fake', object: 'chat.completion', created: 0, model: 'fake',
                        choices: [{ index: 0, message: { role: 'assistant', content: turn.text ?? '', ...(toolCalls.length ? { tool_calls: toolCalls.map(({ index, ...c }) => c) } : {}) }, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }],
                        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                    }));
                    return;
                }
                res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
                res.write(chunk({ role: 'assistant', content: '' }));
                if (turn.text) {
                    res.write(chunk({ content: turn.text }));
                }
                for (const c of toolCalls) {
                    res.write(chunk(turn.emptyContentWithTools ? { content: '', tool_calls: [c] } : { tool_calls: [c] }));
                }
                res.write(chunk({}, toolCalls.length ? 'tool_calls' : 'stop'));
                res.write(`data: ${JSON.stringify({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: 'fake', choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
                res.end('data: [DONE]\n\n');
            };
            if (turn.delayMs) {
                setTimeout(reply, turn.delayMs);
            } else {
                reply();
            }
        });
    });
    server.on('connection', s => { sockets.add(s); s.once('close', () => sockets.delete(s)); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    return {
        url: `http://127.0.0.1:${port}/v1`, apiKey, requests, sideRequests, auth, peers,
        script: t => { script = t; used = 0; requests.length = 0; auth.length = 0; },
        close: () => new Promise<void>(r => { server.close(() => r()); sockets.forEach(s => s.destroy()); }),
    };
}

/** Tool results the model was sent back in a request (role=tool messages), parsed as JSON where possible. */
export function toolResultsIn(request: Json): Json[] {
    return ((request.messages ?? []) as Json[]).filter(m => m.role === 'tool').map(m => {
        try { return JSON.parse(String(m.content)); } catch { return { raw: m.content }; }
    });
}

export const toolNamesIn = (request: Json): string[] => ((request.tools ?? []) as Json[]).map(t => t.function?.name);
