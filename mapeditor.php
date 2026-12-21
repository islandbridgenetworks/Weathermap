<?php
// Map editor: a single page (editor-resources/mapeditor.js) plus the small JSON API below.
// The browser owns the .conf text; this file only lists, loads, draws and saves it.

require_once 'lib/Weathermap.class.php';
require_once 'config.inc.php';

$init_modules = ['web', 'auth'];
require $librenms_base . '/includes/init.php';
// the LibreNMS boot blanks default_mimetype, and with no Content-Type Apache serves an empty page
ini_restore('default_mimetype');

if (!Auth::check()) {
    header('Location: /');
    exit;
}
// maps are files the poller reads, so only admins may write them
if (!Auth::user()->can('admin')) {
    http_response_code(403);
    exit('Only LibreNMS admins can edit maps.');
}

chdir(__DIR__);

function me_json($data, $status = 200)
{
    http_response_code($status);
    header('Content-Type: application/json');
    echo json_encode($data);
    exit;
}

function me_mapfile($name)
{
    global $mapdir;
    if (!is_string($name) || !preg_match('/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.conf$/', $name)) {
        me_json(['error' => 'Map names use letters, numbers, dot, dash and underscore, and end in .conf'], 400);
    }

    return $mapdir . '/' . $name;
}

function me_body()
{
    // a custom header and a JSON body cannot be sent cross-site by a plain form, which blocks CSRF
    if ($_SERVER['REQUEST_METHOD'] !== 'POST' || ($_SERVER['HTTP_X_REQUESTED_WITH'] ?? '') !== 'XMLHttpRequest') {
        me_json(['error' => 'Bad request'], 400);
    }
    $body = json_decode(file_get_contents('php://input'), true);
    if (!is_array($body)) {
        me_json(['error' => 'Bad request'], 400);
    }

    return $body;
}

function me_render($config)
{
    $tmp = tempnam(sys_get_temp_dir(), 'wmap');
    file_put_contents($tmp, $config);
    try {
        $map = new WeatherMap;
        $map->context = 'editor';
        $map->ReadConfig($tmp);
        ob_start();
        $map->DrawMap('', '', 250, true, false, false);
        $png = ob_get_clean();
    } catch (Throwable $e) {
        if (ob_get_level()) {
            ob_end_clean();
        }
        me_json(['error' => 'Could not draw the map: ' . $e->getMessage()], 422);
    } finally {
        unlink($tmp);
    }

    $nodes = [];
    foreach ($map->nodes as $node) {
        if ($node->x === null || str_contains($node->name, 'DEFAULT')) {
            continue;
        }
        $nodes[] = ['name' => $node->name, 'x' => $node->x, 'y' => $node->y, 'boxes' => array_values($node->boundingboxes)];
    }
    $linknames = [];
    foreach ($map->links as $link) {
        $linknames['L' . $link->id] = $link->name;
    }
    $links = [];
    $extras = []; // the legends and the timestamp, so they can be dragged too
    foreach ($map->imap->shapes as $shape) {
        $part = explode(':', $shape->name);
        if ($part[0] === 'LEGEND' || $shape->name === 'TIMESTAMP') {
            $extras[] = ['kind' => strtolower($part[0]), 'name' => $part[1] ?? '', 'box' => [$shape->x1, $shape->y1, $shape->x2, $shape->y2]];
            continue;
        }
        if ($part[0] !== 'LINK' || !isset($linknames[$part[1]])) {
            continue;
        }
        $points = $shape instanceof HTML_ImageMap_Area_Polygon
            ? $shape->points
            : [[$shape->x1, $shape->y1], [$shape->x2, $shape->y1], [$shape->x2, $shape->y2], [$shape->x1, $shape->y2]];
        $links[] = ['name' => $linknames[$part[1]], 'points' => $points];
    }

    me_json(['png' => base64_encode($png), 'width' => $map->width, 'height' => $map->height, 'nodes' => $nodes, 'links' => $links, 'extras' => $extras]);
}

switch ($_GET['api'] ?? '') {
    case '':
        break;

    case 'maps':
        $maps = array_map('basename', glob($mapdir . '/*.conf') ?: []);
        sort($maps);
        me_json(['maps' => $maps, 'writable' => is_writable($mapdir)]);

    case 'load':
        $file = me_mapfile($_GET['map'] ?? '');
        if (!is_file($file)) {
            me_json(['error' => 'No such map'], 404);
        }
        me_json(['config' => file_get_contents($file)]);

    case 'render':
        me_render((string) (me_body()['config'] ?? ''));

    case 'save':
        $body = me_body();
        $file = me_mapfile($body['map'] ?? '');
        if (!empty($body['create']) && file_exists($file)) {
            me_json(['error' => 'A map with that name already exists'], 409);
        }
        // write beside the map then rename, so a failed write never leaves half a file
        $tmp = $file . '.tmp';
        if (file_put_contents($tmp, (string) ($body['config'] ?? '')) === false || !rename($tmp, $file)) {
            me_json(['error' => 'Could not write the map. Check that configs/ is writable by the web server.'], 500);
        }
        me_json(['saved' => true]);

    case 'delete':
        $file = me_mapfile(me_body()['map'] ?? '');
        if (!is_file($file) || !unlink($file)) {
            me_json(['error' => 'Could not delete the map'], 500);
        }
        me_json(['deleted' => true]);

    case 'devices':
        $q = (string) ($_GET['q'] ?? '');
        me_json(['devices' => \App\Models\Device::query()
            ->when($q !== '', fn ($query) => $query->where(fn ($w) => $w->where('hostname', 'like', "%$q%")->orWhere('sysName', 'like', "%$q%")))
            ->orderBy('hostname')->limit(50)->get(['device_id', 'hostname', 'sysName'])]);

    case 'ports':
        me_json(['ports' => \App\Models\Port::where('device_id', (int) ($_GET['device'] ?? 0))->where('deleted', 0)
            ->orderBy('ifIndex')->get(['port_id', 'ifName', 'ifDescr', 'ifAlias', 'ifSpeed'])]);

    case 'images':
        $images = glob('images/*.{png,jpg,jpeg,gif}', GLOB_BRACE) ?: [];
        sort($images);
        me_json(['images' => $images]);

    default:
        me_json(['error' => 'Unknown request'], 404);
}

$base_url = rtrim((string) \App\Facades\LibrenmsConfig::get('base_url', '/'), '/') . '/';
?>
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Weathermap editor</title>
<link rel="stylesheet" href="editor-resources/mapeditor.css">
</head>
<body data-base-url="<?php echo htmlspecialchars($base_url, ENT_QUOTES); ?>">
<header>
  <a class="back" href="<?php echo htmlspecialchars($base_url, ENT_QUOTES); ?>plugin/v1/Weathermap">&larr; Weathermap</a>
  <label>Map <select id="map"></select></label>
  <button id="new" type="button">New map</button>
  <span class="tools" role="group" aria-label="Tool">
    <button id="tool-select" type="button" aria-pressed="true">Select</button>
    <button id="tool-node" type="button" aria-pressed="false">Add node</button>
    <button id="tool-link" type="button" aria-pressed="false">Add link</button>
  </span>
  <button id="undo" type="button" disabled>Undo</button>
  <button id="redo" type="button" disabled>Redo</button>
  <button id="text" type="button" aria-pressed="false">Config text</button>
  <span id="status" role="status" aria-live="polite"></span>
  <button id="save" type="button" class="primary" disabled>Save</button>
</header>
<main>
  <section id="stage" aria-label="Map">
    <div id="canvas"><img id="image" alt="Map preview"><svg id="overlay" xmlns="http://www.w3.org/2000/svg"></svg></div>
    <textarea id="rawmap" spellcheck="false" aria-label="Whole map config" hidden></textarea>
  </section>
  <aside id="panel" aria-label="Properties"></aside>
</main>
<script src="editor-resources/mapeditor.js"></script>
</body>
</html>
