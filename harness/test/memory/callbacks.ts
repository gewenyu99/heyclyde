/** Callbacks that must never carry the person's approval buttons. Most of them may sign in (oauth.ts, CLIENT_HOSTS), which is a different thing. */
export const NOT_HOSTED = [
  // Apps that may sign in, and aren't one of the two chats.
  'https://antigravity.google/oauth-callback', 'https://platform.openai.com/apps-manage/oauth', 'https://openai.com/connector/oauth/abc', 'https://chat.openai.com/connector/oauth/abc',
  'https://x.ai/oauth/callback', 'https://grok.com/oauth/callback', 'https://gemini.google.com/oauth/callback',
  'https://oauth-redirect.googleusercontent.com/r/project', 'https://oauth-redirect-sandbox.googleusercontent.com/r/project', 'https://oauth-redirect-test.googleusercontent.com/a/project',
  // This computer, and app links.
  'http://localhost:6274/callback', 'https://localhost/api/mcp/auth_callback', 'http://127.0.0.1:33418/', 'http://[::1]:7777/oauth/callback', 'https://10.0.0.5/api/mcp/auth_callback', 'cursor://anysphere.cursor-mcp/oauth/callback', 'claude://claude.ai/api/mcp/auth_callback',
  // The right host with another path, port, scheme, query or spelling.
  'https://claude.ai/', 'https://claude.ai/api/mcp/auth_callback/', 'https://claude.ai/api/mcp/auth_callback2', 'https://claude.ai/api/mcp/auth_callback?next=x', 'https://claude.ai/api/mcp/auth_callback#x', 'https://claude.ai/x/../api/mcp/auth_callback',
  'https://claude.ai:8443/api/mcp/auth_callback', 'http://claude.ai/api/mcp/auth_callback', 'https://user@claude.ai/api/mcp/auth_callback', 'https://CLAUDE.ai/api/mcp/auth_callback', ' https://claude.ai/api/mcp/auth_callback', 'https://claude.ai/api/mcp/auth_callback\n',
  'https://chatgpt.com/', 'https://chatgpt.com/connector/oauth/', 'https://chatgpt.com/connector/oauth/a/b', 'https://chatgpt.com/connector/oauth/a?x=1', 'https://chatgpt.com/connector/oauth/a\n', 'https://chatgpt.com/g/some-page', 'http://chatgpt.com/connector_platform_oauth_redirect',
  // Look-alikes.
  'https://claude.ai.example.com/api/mcp/auth_callback', 'https://evil.claude.ai/api/mcp/auth_callback', 'https://notclaude.ai/api/mcp/auth_callback', 'https://claude.ai@example.com/api/mcp/auth_callback', 'https://example.com/https://claude.ai/api/mcp/auth_callback',
  'https://sub.chatgpt.com/connector/oauth/a', 'https://chatgptxcom/connector/oauth/a', 'https://chatgpt.com.example.com/connector/oauth/a', '', 'nonsense',
]
