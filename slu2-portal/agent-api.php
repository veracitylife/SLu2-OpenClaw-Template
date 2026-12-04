<?php
// JSON endpoint for the member's own OpenClaw agent.
// POST            : proxy one chat turn (the gateway token stays on the OpenClaw host).
// GET  ?action=...: read-only helpers the portal page polls.
//     whatsapp_qr    -> current WhatsApp pairing code
//     channels_status-> live channel status from the agent container
require_once __DIR__ . '/auth.php';
require_once __DIR__ . '/agent-lib.php';

header('Content-Type: application/json');
$user = require_login();
if (!slu2_subscriber_gate($user)) { http_response_code(402); echo json_encode(['error' => 'Subscription required.']); exit; }
$memberId = (int)($user['member']['id'] ?? 0);
if ($memberId <= 0) { http_response_code(403); echo json_encode(['error' => 'No subscriber account.']); exit; }

$method = (string)($_SERVER['REQUEST_METHOD'] ?? 'GET');

/* ------------------------------------------------------------- GET helpers */

if ($method === 'GET') {
    $action = (string)($_GET['action'] ?? '');
    if ($action === 'whatsapp_qr') {
        [$ok, $d] = oc_whatsapp_qr($memberId);
        if (!$ok) { http_response_code(502); echo json_encode(['ok' => false, 'error' => $d]); exit; }
        echo json_encode([
            'ok'     => true,
            'paired' => !empty($d['paired']),
            'hasQr'  => !empty($d['hasQr']),
            'qr'     => (string)($d['qr'] ?? ''),
            'raw'    => (string)($d['raw'] ?? ''),
        ]);
        exit;
    }
    if ($action === 'channels_status') {
        [$ok, $d] = oc_channel_status($memberId);
        if (!$ok) { http_response_code(502); echo json_encode(['ok' => false, 'error' => $d]); exit; }
        echo json_encode(['ok' => true, 'data' => $d]);
        exit;
    }
    http_response_code(400);
    echo json_encode(['error' => 'Unknown action.']);
    exit;
}

if ($method !== 'POST') { http_response_code(405); echo json_encode(['error' => 'GET or POST only.']); exit; }

slu2_check_csrf();
$in = json_decode((string)file_get_contents('php://input'), true);
if (!is_array($in)) { http_response_code(400); echo json_encode(['error' => 'Invalid JSON.']); exit; }

$message = trim((string)($in['message'] ?? ''));
$history = is_array($in['messages'] ?? null) ? $in['messages'] : [];
if ($message === '' && !$history) { http_response_code(400); echo json_encode(['error' => 'Message required.']); exit; }

$messages = [];
foreach ($history as $m) {
    if (!is_array($m)) continue;
    $role = (string)($m['role'] ?? '');
    $content = (string)($m['content'] ?? '');
    if ($role === '' || $content === '') continue;
    $messages[] = ['role' => $role, 'content' => $content];
}
if ($message !== '') $messages[] = ['role' => 'user', 'content' => $message];

$agentId = oc_agent_id_for($memberId);
[$code, $d] = oc_call('POST', '/agent/' . rawurlencode($agentId) . '/chat', [
    'messages' => $messages,
    'sessionKey' => 'slu2-member-' . $memberId,
]);

if ($code !== 200) {
    http_response_code(502);
    echo json_encode(['error' => $d['error'] ?? 'The agent did not answer.']);
    exit;
}

$reply = '';
if (isset($d['choices'][0]['message']['content'])) {
    $reply = (string)$d['choices'][0]['message']['content'];
} elseif (isset($d['choices'][0]['text'])) {
    $reply = (string)$d['choices'][0]['text'];
} elseif (isset($d['reply'])) {
    $reply = (string)$d['reply'];
}
if ($reply === '') { http_response_code(502); echo json_encode(['error' => 'Empty reply from the agent.', 'raw' => array_slice($d, 0, 1)]); exit; }

echo json_encode(['ok' => true, 'reply' => $reply]);
