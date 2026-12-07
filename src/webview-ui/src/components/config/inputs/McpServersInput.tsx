export type McpTransport = 'stdio' | 'http' | 'sse';

export interface McpServer {
  name: string;
  /** Transport; omitted → inferred from `url` (present means http) or `command`. */
  type?: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  timeout?: number;
}

function transportOf(server: McpServer): McpTransport {
  const declared = (server.type ?? '').toString().trim().toLowerCase();
  if (declared === 'stdio' || declared === 'http' || declared === 'sse') return declared;
  if (declared === 'https' || declared === 'streamable-http') return 'http';
  return server.url ? 'http' : 'stdio';
}

/** Render a key/value map as one "Key: value" line per entry. */
function pairsToText(pairs?: Record<string, string>): string {
  return Object.entries(pairs ?? {}).map(([key, value]) => `${key}: ${value}`).join('\n');
}

/** Parse "Key: value" (or "KEY=value") lines back into a map; undefined when empty. */
function textToPairs(text: string, separator: ':' | '='): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) continue;
    out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Editor for MCP server configurations — local servers (stdio: command, args, env)
 * and remote servers (http/https or legacy sse: url, headers).
 */
export function McpServersInput({ value, onChange }: { value: McpServer[]; onChange: (servers: McpServer[]) => void }) {
  const addServer = () => {
    onChange([...value, { name: '', type: 'stdio', command: '', args: [] }]);
  };

  const removeServer = (idx: number) => {
    onChange(value.filter((_, i) => i !== idx));
  };

  const updateServer = (idx: number, field: keyof McpServer, fieldValue: any) => {
    const updated = [...value];
    updated[idx] = { ...updated[idx], [field]: fieldValue };
    onChange(updated);
  };

  const updateArgs = (idx: number, argsStr: string) => {
    const args = argsStr.split(',').map(s => s.trim()).filter(Boolean);
    updateServer(idx, 'args', args.length > 0 ? args : undefined);
  };

  return (
    <div className="config-mcp">
      {value.length === 0 && (
        <div className="config-mcp-empty">No MCP servers configured. Click + to add one.</div>
      )}
      {value.map((server, idx) => {
        const transport = transportOf(server);
        return (
          <div key={idx} className="config-mcp-server">
            <div className="config-mcp-server-header">
              <span className="config-mcp-server-num">
                {`Server ${idx + 1} — ${server.name || 'unnamed'}`}
              </span>
              <button className="config-mcp-remove" onClick={() => removeServer(idx)} title="Remove server">
                ×
              </button>
            </div>
            <div className="config-mcp-fields">
            <div className="config-mcp-row">
              <label className="config-mcp-label">Name</label>
              <input
                className="config-input"
                type="text"
                value={server.name}
                onChange={e => updateServer(idx, 'name', e.target.value)}
                placeholder="myserver"
              />
            </div>
            <div className="config-mcp-row">
              <label className="config-mcp-label">Transport</label>
              <select
                className="config-input"
                value={transport}
                onChange={e => updateServer(idx, 'type', e.target.value as McpTransport)}
              >
                <option value="stdio">stdio — local process</option>
                <option value="http">http/https — Streamable HTTP</option>
                <option value="sse">sse — legacy HTTP+SSE</option>
              </select>
            </div>
            {transport === 'stdio' ? (
              <>
                <div className="config-mcp-row">
                  <label className="config-mcp-label">Command</label>
                  <input
                    className="config-input"
                    type="text"
                    value={server.command ?? ''}
                    onChange={e => updateServer(idx, 'command', e.target.value)}
                    placeholder="npx -y @modelcontextprotocol/server-..."
                  />
                </div>
                <div className="config-mcp-row">
                  <label className="config-mcp-label">Args</label>
                  <input
                    className="config-input"
                    type="text"
                    value={server.args?.join(', ') ?? ''}
                    onChange={e => updateArgs(idx, e.target.value)}
                    placeholder="-y, @modelcontextprotocol/server-filesystem, /path/to/dir"
                  />
                </div>
                <div className="config-mcp-row">
                  <label className="config-mcp-label">Env</label>
                  <textarea
                    className="config-input config-input-multiline"
                    value={pairsToText(server.env)}
                    onChange={e => updateServer(idx, 'env', textToPairs(e.target.value, '='))}
                    placeholder={'ONE_PER_LINE=value\nANOTHER=value'}
                  />
                </div>
              </>
            ) : (
              <>
                <div className="config-mcp-row">
                  <label className="config-mcp-label">URL</label>
                  <input
                    className="config-input"
                    type="text"
                    value={server.url ?? ''}
                    onChange={e => updateServer(idx, 'url', e.target.value)}
                    placeholder="https://mcp.example.com/mcp"
                  />
                </div>
                <div className="config-mcp-row">
                  <label className="config-mcp-label">Headers</label>
                  <textarea
                    className="config-input config-input-multiline"
                    value={pairsToText(server.headers)}
                    onChange={e => updateServer(idx, 'headers', textToPairs(e.target.value, ':'))}
                    placeholder={'Authorization: Bearer <token>\nX-Api-Key: <key>'}
                  />
                </div>
                <div className="config-mcp-hint">
                  {transport === 'sse'
                    ? 'The server must expose an SSE stream at this URL and advertise its message endpoint.'
                    : 'https:// endpoints are used over TLS automatically; the server must speak Streamable HTTP.'}
                </div>
              </>
            )}
            <div className="config-mcp-row">
              <label className="config-mcp-label">Timeout (ms)</label>
              <input
                className="config-input"
                type="number"
                value={server.timeout ?? ''}
                onChange={e => updateServer(idx, 'timeout', e.target.value ? Number(e.target.value) : undefined)}
                placeholder="30000"
              />
            </div>
            </div>
          </div>
        );
      })}
      <button className="config-mcp-add" onClick={addServer}>
        + Add MCP server
      </button>
      <details className="config-mcp-guide">
        <summary>About MCP servers</summary>
        <div>
          <p>
            Local servers run over <b>stdio</b>. Remote servers are reached over <b>http</b> — Streamable HTTP,
            with <code>https://</code> endpoints used over TLS automatically — or the older <b>sse</b> transport.
            Their tools are exposed to the AI as <code>mcp__&lt;server&gt;__&lt;tool&gt;</code>.
          </p>
          <pre>{`{
  "name": "remote",
  "url": "https://mcp.example.com/mcp",
  "headers": { "Authorization": "Bearer <token>" }
}`}</pre>
          <pre>{`{
  "name": "files",
  "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/dir"]
}`}</pre>
        </div>
      </details>
    </div>
  );
}
