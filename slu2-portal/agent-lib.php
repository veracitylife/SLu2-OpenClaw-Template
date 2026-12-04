<?php
// SLU2 <-> OpenClaw agent library. 2026-12-04 (Hephaestus).
// Server-side client for the provisioning service on the OpenClaw host (Tailscale).
// The bearer token and the relay key stay server-side; only a one-time reveal reaches the browser.
require_once __DIR__ . '/auth.php';

// Load /dashboard/.env once (STRIPE_*, OPENCLAW_*). Never prints values.
function oc_env($key, $default = '')
{
    static $loaded = false;
    if (!$loaded) {
        $loaded = true;
        $f = __DIR__ . '/.env';
        if (is_file($f)) {
            foreach (file($f, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) as $line) {
                $line = trim($line);
                if ($line === '' || $line[0] === '#' || strpos($line, '=') === false) continue;
                [$k, $v] = array_map('trim', explode('=', $line, 2));
                if ($k !== '' && getenv($k) === false) putenv("$k=$v");
            }
        }
    }
    $v = getenv($key);
    return ($v === false || $v === '') ? $default : $v;
}

function oc_config()
{
    return [
        'url'   => rtrim(oc_env('OPENCLAW_API_URL', 'http://100.116.72.58:8787'), '/'),
        'token' => oc_env('OPENCLAW_API_TOKEN', ''),
    ];
}

// Call the provisioning API. Returns [httpCode, array].
function oc_call($method, $path, $body = null)
{
    $c = oc_config();
    if ($c['token'] === '') {
        return [503, ['error' => 'OpenClaw provisioning is not configured on this server.']];
    }
    $ch = curl_init($c['url'] . $path);
    $h = ['Authorization: Bearer ' . $c['token'], 'Accept: application/json'];
    curl_setopt_array($ch, [
        CURLOPT_CUSTOMREQUEST => $method,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 180,
        CURLOPT_CONNECTTIMEOUT => 5,
    ]);
    if ($body !== null) {
        $h[] = 'Content-Type: application/json';
        curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($body));
    }
    curl_setopt($ch, CURLOPT_HTTPHEADER, $h);
    $out = curl_exec($ch);
    $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    if ($out === false) return [502, ['error' => 'The OpenClaw provisioning service is not reachable.']];
    $d = json_decode($out, true);
    return [$code, is_array($d) ? $d : ['error' => 'Unexpected reply from the provisioning service.']];
}

/* ---------------------------------------------------------------- local agent registry */

function oc_agents_migrate()
{
    slu2_db()->exec('CREATE TABLE IF NOT EXISTS agents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER NOT NULL UNIQUE,
        agent_id TEXT NOT NULL DEFAULT "",
        plan TEXT NOT NULL DEFAULT "",
        status TEXT NOT NULL DEFAULT "none",
        stripe_customer TEXT NOT NULL DEFAULT "",
        relay_key_hash TEXT NOT NULL DEFAULT "",
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL)');
}

function oc_agent_for_member($memberId)
{
    oc_agents_migrate();
    $st = slu2_db()->prepare('SELECT * FROM agents WHERE member_id = ?');
    $st->execute([(int)$memberId]);
    return $st->fetch() ?: null;
}

function oc_agent_by_stripe($customer)
{
    oc_agents_migrate();
    $st = slu2_db()->prepare('SELECT * FROM agents WHERE stripe_customer = ?');
    $st->execute([(string)$customer]);
    return $st->fetch() ?: null;
}

function oc_agent_upsert($memberId, array $fields)
{
    oc_agents_migrate();
    $now = time();
    $row = oc_agent_for_member($memberId);
    if (!$row) {
        slu2_db()->prepare('INSERT INTO agents (member_id, agent_id, plan, status, stripe_customer, relay_key_hash, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
            ->execute([
                (int)$memberId,
                $fields['agent_id'] ?? oc_agent_id_for($memberId),
                $fields['plan'] ?? '',
                $fields['status'] ?? 'none',
                $fields['stripe_customer'] ?? '',
                $fields['relay_key_hash'] ?? '',
                $now, $now,
            ]);
        return oc_agent_for_member($memberId);
    }
    $sets = [];
    $args = [];
    foreach (['agent_id', 'plan', 'status', 'stripe_customer', 'relay_key_hash'] as $k) {
        if (array_key_exists($k, $fields)) { $sets[] = $k . ' = ?'; $args[] = $fields[$k]; }
    }
    if ($sets) {
        $args[] = $now;
        $args[] = (int)$memberId;
        slu2_db()->prepare('UPDATE agents SET ' . implode(', ', $sets) . ', updated_at = ? WHERE member_id = ?')->execute($args);
    }
    return oc_agent_for_member($memberId);
}

// Deterministic agent id: one OpenClaw container per SLU2 member.
function oc_agent_id_for($memberId)
{
    return 'slu2-' . (int)$memberId;
}

function oc_hash_key($key)
{
    return $key === '' ? '' : substr(hash('sha256', $key), 0, 32);
}

/* ---------------------------------------------------------------- actions */

// Provision (or re-provision) the member's OpenClaw agent. Returns [ok, message, oneTimeKey].
function oc_provision_member($memberId, $plan, $stripeCustomer = '')
{
    $agentId = oc_agent_id_for($memberId);
    [$code, $d] = oc_call('POST', '/provision-agent', ['customerId' => (string)(int)$memberId, 'plan' => $plan]);
    if ($code !== 200 || empty($d['agentId'])) {
        oc_agent_upsert($memberId, ['agent_id' => $agentId, 'plan' => $plan, 'status' => 'error', 'stripe_customer' => $stripeCustomer]);
        return [false, $d['error'] ?? ('Provisioning failed (HTTP ' . $code . ')'), ''];
    }
    $key = (string)($d['relayKey'] ?? '');
    oc_agent_upsert($memberId, [
        'agent_id' => $d['agentId'],
        'plan' => $plan,
        'status' => $d['status'] ?? 'provisioning',
        'stripe_customer' => $stripeCustomer,
        'relay_key_hash' => oc_hash_key($key),
    ]);
    return [true, 'Agent ' . $d['agentId'] . ' is ' . ($d['status'] ?? 'provisioning') . '.', $key];
}

function oc_destroy_member($memberId)
{
    $agentId = oc_agent_id_for($memberId);
    [$code, $d] = oc_call('POST', '/destroy-agent', ['customerId' => (string)(int)$memberId]);
    oc_agent_upsert($memberId, ['status' => $code === 200 ? 'destroyed' : 'error']);
    return [$code === 200, $d['error'] ?? 'Agent destroyed and its key revoked.'];
}

function oc_rotate_member($memberId)
{
    $agentId = oc_agent_id_for($memberId);
    [$code, $d] = oc_call('POST', '/agent/' . rawurlencode($agentId) . '/rotate-key');
    if ($code !== 200 || empty($d['relayKey'])) {
        return [false, $d['error'] ?? ('Rotate failed (HTTP ' . $code . ')'), ''];
    }
    oc_agent_upsert($memberId, ['relay_key_hash' => oc_hash_key($d['relayKey'])]);
    return [true, 'A new relay key was issued and the agent restarted.', $d['relayKey']];
}

function oc_push_llm_key($memberId, $llmKey)
{
    $agentId = oc_agent_id_for($memberId);
    [$code, $d] = oc_call('POST', '/agent/' . rawurlencode($agentId) . '/config', ['llmKey' => $llmKey]);
    return $code === 200;
}

// Live state straight from the provisioning service (container state per agent).
function oc_live_agents()
{
    [$code, $d] = oc_call('GET', '/agents');
    if ($code !== 200) return [];
    $out = [];
    foreach (($d['agents'] ?? []) as $a) {
        if (!empty($a['agentId'])) $out[$a['agentId']] = $a;
    }
    return $out;
}

/* ================================================================
   Portal features added 2026-12-04: SOUL.md, gateway/model,
   token rotation, and channels (Telegram / Slack / WhatsApp).
   Each wraps one provisioning-service route; secrets never
   travel to the browser except a one-time key reveal.
   ================================================================ */

/* -------------------------------------------------------------------- SOUL.md */

// Returns [ok, soulTextOrError].
function oc_get_soul($memberId)
{
    $agentId = oc_agent_id_for($memberId);
    [$code, $d] = oc_call('GET', '/agent/' . rawurlencode($agentId) . '/soul');
    if ($code === 200) return [true, (string)($d['soul'] ?? '')];
    if ($code === 404) return [true, ''];   // no SOUL.md yet is not an error
    return [false, $d['error'] ?? ('Could not read SOUL.md (HTTP ' . $code . ')')];
}

// Returns [ok, message].
function oc_set_soul($memberId, $body)
{
    $agentId = oc_agent_id_for($memberId);
    [$code, $d] = oc_call('POST', '/agent/' . rawurlencode($agentId) . '/soul',
        ['soul' => (string)$body, 'reload' => true]);
    if ($code === 200 && !empty($d['updated'])) {
        return [true, 'SOUL.md saved (' . (int)($d['bytes'] ?? 0) . ' bytes) and the agent restarted.'];
    }
    return [false, $d['error'] ?? ('Could not save SOUL.md (HTTP ' . $code . ')')];
}

/* ------------------------------------------------------------ gateway + model */

// Full agent status from the provisioning service (model, gateway port/bind, digest, channels).
function oc_agent_status($memberId)
{
    $agentId = oc_agent_id_for($memberId);
    [$code, $d] = oc_call('GET', '/agent/' . rawurlencode($agentId));
    return $code === 200 ? $d : null;
}

// Returns [ok, message].
function oc_set_gateway($memberId, array $body)
{
    $agentId = oc_agent_id_for($memberId);
    $send = [];
    foreach (['port', 'bind', 'model', 'publicUrl'] as $k) {
        if (isset($body[$k]) && $body[$k] !== '') $send[$k] = $body[$k];
    }
    if (isset($body['fallbacks']) && $body['fallbacks'] !== '') {
        $send['fallbacks'] = is_array($body['fallbacks'])
            ? $body['fallbacks']
            : array_values(array_filter(array_map('trim', explode(',', (string)$body['fallbacks']))));
    }
    if (!$send) return [false, 'Nothing to change.'];
    [$code, $d] = oc_call('POST', '/agent/' . rawurlencode($agentId) . '/gateway', $send);
    if ($code === 200) return [true, 'Gateway and model settings saved; the agent restarted.'];
    return [false, $d['error'] ?? ('Could not save gateway settings (HTTP ' . $code . ')')];
}

// Rotate the gateway token and/or the relay key. Returns [ok, message, oneTimeKey].
function oc_rotate_tokens($memberId, $which = 'both')
{
    $agentId = oc_agent_id_for($memberId);
    if (!in_array($which, ['gateway', 'relay', 'both'], true)) $which = 'both';
    [$code, $d] = oc_call('POST', '/agent/' . rawurlencode($agentId) . '/tokens', ['rotate' => $which]);
    if ($code !== 200) return [false, $d['error'] ?? ('Rotate failed (HTTP ' . $code . ')'), ''];
    if ($which === 'relay' || $which === 'both') {
        if (!empty($d['relayKey'])) oc_agent_upsert($memberId, ['relay_key_hash' => oc_hash_key($d['relayKey'])]);
    }
    $key = (string)($d['relayKey'] ?? '');
    return [true, 'Rotated ' . $which . ($which === 'both' || $which === 'gateway' ? ' (new gateway token written to the agent)' : '') . '.', $key];
}

/* ------------------------------------------------------------------- channels */

// Returns [ok, map].
function oc_list_channels($memberId)
{
    $agentId = oc_agent_id_for($memberId);
    [$code, $d] = oc_call('GET', '/agent/' . rawurlencode($agentId) . '/channels');
    if ($code === 200) return [true, is_array($d['channels'] ?? null) ? $d['channels'] : []];
    return [false, $d['error'] ?? ('Could not list channels (HTTP ' . $code . ')')];
}

// Live channel status (probes the running container). Returns [ok, data].
function oc_channel_status($memberId)
{
    $agentId = oc_agent_id_for($memberId);
    [$code, $d] = oc_call('GET', '/agent/' . rawurlencode($agentId) . '/channels/status');
    return $code === 200 ? [true, $d] : [false, $d['error'] ?? ('Could not read channel status (HTTP ' . $code . ')')];
}

// Connect telegram|slack|whatsapp. Returns [ok, message].
function oc_connect_channel($memberId, $kind, array $body)
{
    $agentId = oc_agent_id_for($memberId);
    $kind = strtolower(preg_replace('/[^a-z0-9-]/', '', (string)$kind));
    if (!in_array($kind, ['telegram', 'slack', 'whatsapp'], true)) return [false, 'Unknown channel.'];
    [$code, $d] = oc_call('POST', '/agent/' . rawurlencode($agentId) . '/channels/' . $kind, $body);
    if ($code === 200) {
        if ($kind === 'whatsapp') return [true, 'WhatsApp pairing started. Scan the code below in WhatsApp under Linked devices.'];
        return [true, ucfirst($kind) . ' connected and the agent restarted.'];
    }
    return [false, $d['error'] ?? ($d['detail'] ?? ('Could not connect ' . $kind . ' (HTTP ' . $code . ')'))];
}

// Returns [ok, message].
function oc_remove_channel($memberId, $kind)
{
    $agentId = oc_agent_id_for($memberId);
    $kind = strtolower(preg_replace('/[^a-z0-9-]/', '', (string)$kind));
    if ($kind === '') return [false, 'Unknown channel.'];
    [$code, $d] = oc_call('POST', '/agent/' . rawurlencode($agentId) . '/channels/' . $kind . '/remove');
    if ($code === 200) return [true, ucfirst($kind) . ' disconnected.'];
    return [false, $d['error'] ?? ('Could not remove ' . $kind . ' (HTTP ' . $code . ')')];
}

// Current WhatsApp pairing QR (text art). Returns [ok, data].
function oc_whatsapp_qr($memberId)
{
    $agentId = oc_agent_id_for($memberId);
    [$code, $d] = oc_call('GET', '/agent/' . rawurlencode($agentId) . '/channels/whatsapp/qr');
    return $code === 200 ? [true, $d] : [false, $d['error'] ?? ('Could not read the WhatsApp QR (HTTP ' . $code . ')')];
}
