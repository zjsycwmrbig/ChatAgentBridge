const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { JSDOM } = require('jsdom');

const source = readFileSync(require.resolve('../userscripts/better-gemini.user.js'), 'utf8');

function fixture(t) {
  const { window } = new JSDOM(`<side-navigation-v2>
    <bard-sidenav><pre>echo sidebar</pre></bard-sidenav>
    <bard-sidenav-content><action-card><pre>echo action</pre></action-card>
    <user-query><pre>echo user</pre></user-query>
    <model-response><message-content id="old"><pre>echo old</pre></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
    </bard-sidenav-content></side-navigation-v2>`, {
    url: 'https://gemini.google.com/app/demo', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => window.close());
  const requests = [], notifications = [];
  window.matchMedia = () => ({ matches: false });
  window.confirm = () => true;
  window.GM_notification = info => notifications.push(info.text);
  window.GM_xmlhttpRequest = req => requests.push(req);
  window.GM_setClipboard = text => { window.promptText = text; };
  window.document.querySelector('.ql-editor').getBoundingClientRect = () => ({ width: 300 });
  // Boot the real drawer without registering background timers or network probes.
  const boot = source.lastIndexOf("  if (document.readyState === 'loading')");
  window.eval(source.slice(0, boot) + `
    ensureUI();
    state.enabled = true;
    Object.assign(bridgeState, {enabled:true, activePort:17321, status:'ok', fabTab:'bash'});
    renderFloatingFabList(true);
    window.api = { ui, tickBash, insertBashPrompt, collectPageBashBlocks, bridgeState,
      insertTunnelPrompt, connectFolderAndInsert, buildFolderCandidates, isEditableComposerEl };
  })();`);
  const { api, document } = window;
  function reply() {
    api.insertBashPrompt(true);
    const response = document.createElement('model-response');
    response.innerHTML = `<message-content id="new"><code-block><pre><code data-code-language="shell"></code></pre></code-block></message-content>
      <message-actions footer><copy-button></copy-button></message-actions>`;
    document.querySelector('bard-sidenav-content').appendChild(response);
    const code = response.querySelector('code');
    code.textContent = window.promptText.split('```bash\n')[1].split('\n```')[0]
      .replace('<简述目的及影响>', '查看当前目录').replace('<命令本体>', 'pwd');
    return code;
  }
  return { ...api, requests, notifications, reply, window };
}

for (const reuse of [true, false]) {
  test(`${reuse ? 'reused' : 'new'} tunnel combines original prompt and project Bash protocol without authorization`, async t => {
    const { window, bridgeState, connectFolderAndInsert, buildFolderCandidates, isEditableComposerEl, tickBash } = fixture(t);
    const editor = window.document.querySelector('.ql-editor');
    assert.ok(isEditableComposerEl(editor));
    const tunnel = { host: 'moss', cwd: '/work/my project', prompt: 'custom MCP context', tunnelId: 'demo' };
    bridgeState.selectedHost = 'moss';
    bridgeState.hosts.push({ id: 'moss', online: true });
    const posts = [];
    window.GM_xmlhttpRequest = req => {
      const path = new URL(req.url).pathname;
      if (req.method === 'POST') posts.push(path);
      const responses = {
        '/health': { ok: true, service: 'chat-agent-local-bridge' },
        '/tunnels': { tunnels: [tunnel] }, '/tunnels/start': { tunnel }, '/hosts': { hosts: bridgeState.hosts },
      };
      req.onload({ status: 200, responseText: JSON.stringify(responses[path] || {}) });
    };
    await connectFolderAndInsert({ hostId: 'moss', cwd: tunnel.cwd }, { preferReuse: reuse, replaceTrigger: '#' });
    assert.match(window.promptText, /^custom MCP context\n\nBash/);
    assert.match(window.promptText, /# @host: moss\n# @cwd: \/work\/my project\n# @desc:/);
    assert.equal(editor.textContent, window.promptText.replaceAll('\n', ''));
    assert.equal(buildFolderCandidates('')[0].hostId, 'moss');
    assert.equal(tunnel.prompt, 'custom MCP context');
    tickBash();
    assert.deepEqual(posts, reuse ? [] : ['/tunnels/start']);
  });
}

test('switch disables automatic protocol attachment and preserves the original template', t => {
  const { window, ui, insertTunnelPrompt } = fixture(t);
  ui.bashSettings.panel.querySelector('[aria-label="接入隧道时自动附加 Bash 协议"]').click();
  insertTunnelPrompt({ host: 'local', cwd: '/project', prompt: 'original\n' });
  assert.equal(window.promptText, 'original\n');
});

test('direct authorization uses bound project cwd and rejects a substituted path', t => {
  const { insertTunnelPrompt, reply, tickBash, requests } = fixture(t);
  insertTunnelPrompt({ host: 'local', cwd: '/project', prompt: 'original' });
  const code = reply();
  assert.match(code.textContent, /# @cwd: \/project/);
  code.textContent = code.textContent.replace('/project', '/elsewhere');
  tickBash();
  tickBash();
  assert.equal(requests.length, 0);
});

test('Bash list excludes non-replies and opening a row does not execute', t => {
  const { ui, requests, collectPageBashBlocks } = fixture(t);
  assert.equal(collectPageBashBlocks().length, 1);
  const card = ui.bcFabList.querySelector('details');
  assert.equal(card.open, false);
  card._onPrimary();
  assert.equal(card.open, true);
  assert.equal(requests.length, 0);
  const scope = ui.bashSettings.panel.querySelector('select');
  scope.value = 'tagged';
  scope.onchange();
  assert.equal(collectPageBashBlocks().length, 0);
});

test('stable matching answer sends only the body once, even on timeout', async t => {
  const { reply, tickBash, requests, notifications } = fixture(t);
  const code = reply();
  tickBash();
  code.textContent = code.textContent.replace('pwd', 'pwd\necho done');
  tickBash();
  assert.equal(requests.length, 0);
  tickBash();
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0].data), { host: 'local', cmd: 'pwd\necho done', cwd: '', timeoutMs: 120000 });
  requests[0].ontimeout();
  await new Promise(resolve => setImmediate(resolve));
  tickBash();
  assert.equal(requests.length, 1);
  assert.equal(notifications.length, 2);
});

test('changing conversations consumes the authorization even when navigating back', t => {
  const { reply, tickBash, requests, window } = fixture(t);
  reply();
  window.history.replaceState({}, '', '/app/another');
  tickBash();
  window.history.replaceState({}, '', '/app/demo');
  tickBash();
  tickBash();
  assert.equal(requests.length, 0);
});

test('selected remote host receives the command and its result appears on the card', async t => {
  const { reply, tickBash, requests, bridgeState, ui, insertTunnelPrompt } = fixture(t);
  bridgeState.hosts.push({ id: 'remote', online: true });
  bridgeState.selectedHost = 'remote';
  insertTunnelPrompt({ host: 'remote', cwd: '/work/my project', prompt: 'original' });
  reply();
  tickBash();
  tickBash();
  assert.equal(JSON.parse(requests[0].data).host, 'remote');
  assert.equal(JSON.parse(requests[0].data).cwd, '/work/my project');
  requests[0].onload({ status: 200, responseText: JSON.stringify({ host: 'remote', exitCode: 0, stdout: '/home/demo' }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(ui.bcFabList.querySelector('summary').textContent, /remote · 查看当前目录.*exit 0/);
  assert.match(ui.bcFabList.querySelector('.bc-bash-out').textContent, /\/home\/demo/);
});

for (const [name, change] of Object.entries({
  host: code => code.textContent = code.textContent.replace('local', 'other'),
  id: code => code.textContent = code.textContent.replace(/v1 .+/, 'v1 00000000-0000-4000-8000-000000000000'),
  incomplete: code => code.textContent = code.textContent.replace('# @end', ''),
  duplicate: code => code.parentNode.after(code.parentNode.cloneNode(true)),
  streaming: code => code.closest('model-response').querySelector('message-actions').remove(),
})) {
  test(`direct execution rejects ${name}`, t => {
    const { reply, tickBash, requests } = fixture(t);
    change(reply());
    tickBash();
    tickBash();
    assert.equal(requests.length, 0);
  });
}
