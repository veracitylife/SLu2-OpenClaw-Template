<?php
// SLU2 client portal: your OpenClaw agent. 2026-12-04 (Hephaestus).
// Subscribers (SEO packages and One Rate LLM plans) get a dedicated OpenClaw agent on the
// OpenClaw host. This page is the portal: status, one-time relay key, key rotation, teardown,
// SOUL.md, gateway/model settings, and channel connections (Telegram / Slack / WhatsApp).
require_once __DIR__ . '/auth.php';
require_once __DIR__ . '/agent-lib.php';
$user = require_login();

if (!slu2_subscriber_gate($user)) {
    slu2_page_start('Your Agent', 'agent');
    slu2_payment_gateway_panel('feature');
    slu2_page_end();
    exit;
}

$memberId = (int)($user['member']['id'] ?? 0);
if ($memberId <= 0) {   // alpha / cms_admin without a member row
    slu2_page_start('Your Agent', 'agent');
    echo '<div class="top-bar"><div><p class="crumbs">Account</p><h1>Your Agent</h1></div></div>';
    echo '<section class="panel"><p class="muted">Your agent is created from a subscriber account. Sign in with your subscriber email to manage it.</p></section>';
    slu2_page_end();
    exit;
}

$ent = slu2_entitlements($user);
$plan = (string)($ent['package'] ?? '') ?: (string)($user['plan'] ?? 'standard');
$oneTimeKey = null;

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    slu2_check_csrf();
    $action = (string)($_POST['action'] ?? '');
    if ($action === 'provision') {
        [$ok, $msg, $key] = oc_provision_member($memberId, $plan);
        slu2_flash($msg, $ok ? 'ok' : 'err');
        if ($ok && $key !== '') $oneTimeKey = $key;
    } elseif ($action === 'rotate') {
        [$ok, $msg, $key] = oc_rotate_member($memberId);
        slu2_flash($msg, $ok ? 'ok' : 'err');
        if ($ok && $key !== '') $oneTimeKey = $key;
    } elseif ($action === 'destroy') {
        [$ok, $msg] = oc_destroy_member($memberId);
        slu2_flash($msg, $ok ? 'ok' : 'err');
    } elseif ($action === 'connect_llm') {
        require_once __DIR__ . '/onerate-lib.php';
        $tok = function_exists('orl_token') ? orl_token() : '';
        if ($tok === '') {
            slu2_flash('One Rate LLM is not configured on this server.', 'err');
        } else {
            $ch = curl_init(ORL_GATEWAY . '/internal/admin/relay-keys');
            curl_setopt_array($ch, [
                CURLOPT_POST => true, CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 20, CURLOPT_CONNECTTIMEOUT => 3,
                CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . $tok, 'Accept: application/json',
                    'X-Admin-Email: ' . (string)$user['email'], 'Content-Type: application/json'],
                CURLOPT_POSTFIELDS => json_encode(['label' => 'openclaw-' . oc_agent_id_for($memberId), 'tier' => (string)($ent['llm'] ?: 'pro'), 'owner' => (string)$user['email'], 'ips' => '']),
            ]);
            $out = curl_exec($ch);
            $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
            curl_close($ch);
            $d = json_decode((string)$out, true);
            if ($code === 200 && !empty($d['key'])) {
                $pushed = oc_push_llm_key($memberId, (string)$d['key']);
                slu2_flash($pushed ? 'Your agent now has its own One Rate LLM key.' : 'Key issued, but the agent did not accept it yet.', $pushed ? 'ok' : 'warn');
            } else {
                slu2_flash($d['error'] ?? 'Could not issue a One Rate key.', 'err');
            }
        }
    } elseif ($action === 'soul_save') {
        [$ok, $msg] = oc_set_soul($memberId, (string)($_POST['soul'] ?? ''));
        slu2_flash($msg, $ok ? 'ok' : 'err');
    } elseif ($action === 'gateway_save') {
        [$ok, $msg] = oc_set_gateway($memberId, [
            'port'      => (string)($_POST['port'] ?? ''),
            'bind'      => (string)($_POST['bind'] ?? ''),
            'model'     => (string)($_POST['model'] ?? ''),
            'fallbacks' => (string)($_POST['fallbacks'] ?? ''),
            'publicUrl' => (string)($_POST['publicUrl'] ?? ''),
        ]);
        slu2_flash($msg, $ok ? 'ok' : 'err');
    } elseif ($action === 'rotate_gateway') {
        [$ok, $msg] = oc_rotate_tokens($memberId, 'gateway');
        slu2_flash($msg, $ok ? 'ok' : 'err');
    } elseif ($action === 'rotate_both') {
        [$ok, $msg, $key] = oc_rotate_tokens($memberId, 'both');
        slu2_flash($msg, $ok ? 'ok' : 'err');
        if ($ok && $key !== '') $oneTimeKey = $key;
    } elseif ($action === 'connect_telegram') {
        [$ok, $msg] = oc_connect_channel($memberId, 'telegram', ['token' => trim((string)($_POST['token'] ?? ''))]);
        slu2_flash($msg, $ok ? 'ok' : 'err');
    } elseif ($action === 'connect_slack') {
        [$ok, $msg] = oc_connect_channel($memberId, 'slack', [
            'botToken'      => trim((string)($_POST['botToken'] ?? '')),
            'appToken'      => trim((string)($_POST['appToken'] ?? '')),
            'signingSecret' => trim((string)($_POST['signingSecret'] ?? '')),
        ]);
        slu2_flash($msg, $ok ? 'ok' : 'err');
    } elseif ($action === 'connect_whatsapp') {
        [$ok, $msg] = oc_connect_channel($memberId, 'whatsapp', []);
        slu2_flash($msg, $ok ? 'ok' : 'err');
    } elseif ($action === 'remove_channel') {
        [$ok, $msg] = oc_remove_channel($memberId, (string)($_POST['channel'] ?? ''));
        slu2_flash($msg, $ok ? 'ok' : 'err');
    }
    header('Location: /dashboard/agent.php', true, 303);
    exit;
}

$row = oc_agent_for_member($memberId);
$agentId = $row['agent_id'] ?? oc_agent_id_for($memberId);
$live = oc_live_agents();
$state = $live[$agentId]['state'] ?? null;
$status = $state ?: ($row['status'] ?? 'none');
$configured = oc_config()['token'] !== '';

// Portal extras: SOUL.md, gateway/model, channels. Only read when the agent exists.
$soul = '';
$statusDetail = null;
$channels = [];
if ($configured && $row) {
    [$sok, $soulOrErr] = oc_get_soul($memberId);
    if ($sok) $soul = $soulOrErr;
    $statusDetail = oc_agent_status($memberId);
    [$cok, $chansOrErr] = oc_list_channels($memberId);
    if ($cok) $channels = $chansOrErr;
}
$model = '';
$fallbacks = '';
$gwPort = '';
$gwBind = '';
if (is_array($statusDetail)) {
    $m = $statusDetail['model'] ?? null;
    if (is_array($m)) {
        $model = (string)($m['primary'] ?? '');
        $fallbacks = implode(', ', (array)($m['fallbacks'] ?? []));
    } elseif (is_string($m)) {
        $model = $m;
    }
    $gwPort = (string)($statusDetail['gatewayPort'] ?? '');
    $gwBind = (string)($statusDetail['gatewayBind'] ?? '');
}

header('Cache-Control: no-store');
slu2_page_start('Your Agent', 'agent');
?>
<div class="top-bar">
  <div><p class="crumbs">Account</p><h1>Your OpenClaw agent</h1>
  <p class="muted">A dedicated agent runs for your account on the OpenClaw host. It is private to you and reachable only over the private network.</p></div>
  <span class="count-badge"><?php echo slu2_h($plan); ?></span>
</div>

<?php if (!$configured): ?>
<section class="panel"><p class="flash err">The agent service is not configured on this server yet. Set <code>OPENCLAW_API_URL</code> and <code>OPENCLAW_API_TOKEN</code> in the dashboard <code>.env</code>.</p></section>
<?php endif; ?>

<section class="panel">
  <h2>Status</h2>
  <table class="table">
    <tbody>
      <tr><th>Agent</th><td><code><?php echo slu2_h($agentId); ?></code></td></tr>
      <tr><th>Plan</th><td><?php echo slu2_h($ent['label'] ?? $plan); ?></td></tr>
      <tr><th>State</th><td><span class="pill <?php echo in_array($status, ['running', 'Up'], true) || strpos((string)$status, 'Up') === 0 ? 'pill-pass' : 'pill-warn'; ?>"><?php echo slu2_h((string)$status); ?></span></td></tr>
      <tr><th>Relay key</th><td><?php echo $row && !empty($row['relay_key_hash']) ? 'issued (shown once at creation)' : '<span class="muted">not issued yet</span>'; ?></td></tr>
      <tr><th>Updated</th><td><?php echo $row ? slu2_h(date('Y-m-d H:i', (int)$row['updated_at'])) : '<span class="muted">never</span>'; ?></td></tr>
    </tbody>
  </table>
</section>

<?php if ($oneTimeKey): ?>
<section class="panel">
  <p class="flash warn"><strong>Copy this relay key now.</strong> It is shown only once and cannot be recovered.</p>
  <div class="form-actions">
    <input id="oc-key" readonly value="<?php echo slu2_h($oneTimeKey); ?>" onclick="this.select()" style="font-family:monospace;flex:1;min-width:280px">
    <button type="button" class="btn primary" onclick="navigator.clipboard.writeText(document.getElementById('oc-key').value).then(function(){this.textContent='Copied'}.bind(this))">Copy</button>
  </div>
</section>
<?php endif; ?>

<section class="panel">
  <h2>Manage</h2>
  <div class="form-actions">
    <form method="post" style="display:inline"><?php echo slu2_csrf_field(); ?><input type="hidden" name="action" value="provision">
      <button class="btn primary" type="submit"><?php echo $row ? 'Re-provision / start' : 'Create my agent'; ?></button></form>
    <?php if ($row): ?>
    <form method="post" style="display:inline"><?php echo slu2_csrf_field(); ?><input type="hidden" name="action" value="rotate">
      <button class="btn" type="submit">Rotate relay key</button></form>
    <form method="post" style="display:inline"><?php echo slu2_csrf_field(); ?><input type="hidden" name="action" value="connect_llm">
      <button class="btn" type="submit">Give the agent a One Rate LLM key</button></form>
    <form method="post" style="display:inline" onsubmit="return confirm('Destroy the agent and revoke its key? This cannot be undone.')"><?php echo slu2_csrf_field(); ?><input type="hidden" name="action" value="destroy">
      <button class="btn" type="submit">Destroy agent</button></form>
    <?php endif; ?>
  </div>
</section>

<?php if ($row): ?>
<section class="panel">
  <h2>Personality (SOUL.md)</h2>
  <p class="muted">This is your agent's standing instructions and voice. Changes restart the agent.</p>
  <form method="post"><?php echo slu2_csrf_field(); ?><input type="hidden" name="action" value="soul_save">
    <textarea name="soul" rows="14" spellcheck="false" style="width:100%;font-family:monospace;font-size:13px" placeholder="# Your Agent&#10;&#10;You are ..."><?php echo slu2_h($soul); ?></textarea>
    <div class="form-actions" style="margin-top:8px"><button class="btn primary" type="submit">Save SOUL.md</button>
      <span class="muted"><?php echo $soul !== '' ? (strlen($soul) . ' characters') : 'empty'; ?></span></div>
  </form>
</section>

<section class="panel">
  <h2>Gateway and model</h2>
  <form method="post"><?php echo slu2_csrf_field(); ?><input type="hidden" name="action" value="gateway_save">
    <div class="form-actions">
      <label>Gateway port<br><input name="port" value="<?php echo slu2_h($gwPort); ?>" placeholder="18789" style="width:120px"></label>
      <label>Bind<br><input name="bind" value="<?php echo slu2_h($gwBind); ?>" placeholder="lan" style="width:120px"></label>
      <label style="flex:1">Primary model<br><input name="model" value="<?php echo slu2_h($model); ?>" placeholder="provider/model" style="width:100%"></label>
    </div>
    <div class="form-actions" style="margin-top:8px">
      <label style="flex:1">Fallbacks (comma separated)<br><input name="fallbacks" value="<?php echo slu2_h($fallbacks); ?>" placeholder="provider/model-a, provider/model-b" style="width:100%"></label>
      <label style="flex:1">Public URL<br><input name="publicUrl" placeholder="https://..." style="width:100%"></label>
    </div>
    <div class="form-actions" style="margin-top:8px"><button class="btn primary" type="submit">Save gateway and model</button></div>
  </form>
</section>

<section class="panel">
  <h2>Tokens</h2>
  <p class="muted">Rotate the agent's gateway token (device auth) or relay key. New relay keys are shown once.</p>
  <div class="form-actions">
    <form method="post" style="display:inline"><?php echo slu2_csrf_field(); ?><input type="hidden" name="action" value="rotate_gateway">
      <button class="btn" type="submit">Rotate gateway token</button></form>
    <form method="post" style="display:inline"><?php echo slu2_csrf_field(); ?><input type="hidden" name="action" value="rotate_both">
      <button class="btn" type="submit">Rotate gateway and relay</button></form>
  </div>
</section>

<section class="panel">
  <h2>Channels</h2>
  <p class="muted">Connect your agent to a messaging service. Telegram and Slack use a bot token; WhatsApp pairs by scanning a code.</p>
  <?php if ($channels): ?>
  <table class="table">
    <tbody>
    <?php foreach ($channels as $k => $c): ?>
      <tr><th><?php echo slu2_h(ucfirst((string)$k)); ?></th>
        <td><span class="pill pill-pass">connected</span>
          <?php if (!empty($c['connectedAt'])): ?><span class="muted"><?php echo slu2_h((string)$c['connectedAt']); ?></span><?php endif; ?>
          <?php if (!empty($c['pairing'])): ?><span class="pill pill-warn">pairing</span><?php endif; ?>
        </td>
        <td><form method="post" style="display:inline"><?php echo slu2_csrf_field(); ?><input type="hidden" name="action" value="remove_channel"><input type="hidden" name="channel" value="<?php echo slu2_h((string)$k); ?>">
          <button class="btn" type="submit">Remove</button></form></td></tr>
    <?php endforeach; ?>
    </tbody>
  </table>
  <?php else: ?>
  <p class="muted">No channels connected yet.</p>
  <?php endif; ?>

  <h3 style="margin-top:14px">Telegram</h3>
  <form method="post" class="form-actions"><?php echo slu2_csrf_field(); ?><input type="hidden" name="action" value="connect_telegram">
    <input name="token" placeholder="123456:ABC-DEF..." style="flex:1;min-width:240px">
    <button class="btn" type="submit">Connect Telegram</button></form>

  <h3 style="margin-top:14px">Slack</h3>
  <form method="post"><?php echo slu2_csrf_field(); ?><input type="hidden" name="action" value="connect_slack">
    <div class="form-actions">
      <input name="botToken" placeholder="xoxb-... (bot token)" style="flex:1;min-width:200px">
      <input name="appToken" placeholder="xapp-... (app token)" style="flex:1;min-width:200px">
      <input name="signingSecret" placeholder="signing secret (optional)" style="flex:1;min-width:200px">
    </div>
    <div class="form-actions" style="margin-top:8px"><button class="btn" type="submit">Connect Slack</button></div>
  </form>

  <h3 style="margin-top:14px">WhatsApp</h3>
  <form method="post" style="display:inline"><?php echo slu2_csrf_field(); ?><input type="hidden" name="action" value="connect_whatsapp">
    <button class="btn" type="submit">Start WhatsApp pairing</button></form>
  <button class="btn" type="button" id="wa-refresh">Refresh code</button>
  <p class="muted" id="wa-state"></p>
  <pre id="wa-qr" style="background:#fff;color:#000;padding:8px;border-radius:8px;overflow:auto;font-size:6px;line-height:1;max-height:420px"></pre>
</section>
<script>
(function () {
  var out = document.getElementById('wa-qr');
  var state = document.getElementById('wa-state');
  if (!out) return;
  function load() {
    fetch('/dashboard/agent-api.php?action=whatsapp_qr', { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.ok) { state.textContent = (d && d.error) || 'Unavailable.'; return; }
        if (d.paired) { state.textContent = 'WhatsApp is paired.'; out.textContent = ''; return; }
        if (d.hasQr) { out.textContent = d.qr; state.textContent = 'Scan this in WhatsApp under Linked devices.'; }
        else { state.textContent = 'No code yet. Press Start WhatsApp pairing.'; out.textContent = ''; }
      })
      .catch(function () { state.textContent = 'Could not reach the agent service.'; });
  }
  var btn = document.getElementById('wa-refresh');
  if (btn) btn.addEventListener('click', load);
  load();
  setInterval(load, 5000);
})();
</script>
<?php endif; ?>
<?php slu2_page_end(['config' => ['page' => 'agent', 'agentId' => $agentId, 'status' => (string)$status]]); ?>
