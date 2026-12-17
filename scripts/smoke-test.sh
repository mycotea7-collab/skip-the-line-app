#!/usr/bin/env bash
# smoke-test.sh - End-to-end test with curl. Run: npm run smoke
#
# Starts the server on a spare port with a THROWAWAY database and events
# folder (in /tmp), so real data is never touched. Texts are DRY-RUN only
# (NOTIFY_DRY_RUN=1, no Twilio keys) - no real SMS is ever sent by the tests.
# Uses obviously fake test restaurants/coordinates that exist only here.
set -euo pipefail
cd "$(dirname "$0")/.."

PORT=${SMOKE_PORT:-3999}
# This script uses PORT, PORT+1 and PORT+2. If an earlier run crashed (set -e) before it
# killed its extra servers, one of them can still be listening; then a new server fails to
# bind and curl talks to the OLD server, whose data was changed by later checks (e.g. the
# menu-photo check replaces Demo Grill's menu, so "smash-burger" is not on it). Pick a base
# port where all three are free.
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
while port_busy "$PORT" || port_busy "$((PORT+1))" || port_busy "$((PORT+2))"; do PORT=$((PORT+10)); done
TMP=$(mktemp -d)
mkdir -p "$TMP/events" && cp data/events/_template.json "$TMP/events/"
export SEED_DEMO=0 PORT DB_PATH="$TMP/test.db" EVENTS_DIR="$TMP/events" ADMIN_PASSWORD=smoke-pass BASE_URL="http://localhost:$PORT" \
       STRIPE_SECRET_KEY= SQUARE_APPLICATION_ID= SQUARE_ACCESS_TOKEN= SQUARE_LOCATION_ID= SQUARE_ENV= SQUARE_API_BASE= OPENAI_API_KEY= MENU_AI_MODEL= OPENAI_BASE_URL= TWILIO_ACCOUNT_SID= TWILIO_AUTH_TOKEN= TWILIO_FROM= NOTIFY_DRY_RUN=1 \
       DELIVERY_FEE=10 TAX_RATE=0 ZONE_CHECK=off TIP_DRIVER_PERCENT=50 DRIVER_SPEED_KMH=15 STOP_MINUTES=3 \
       MAX_STOPS_PER_DRIVER=6 CLOSE_ALERT_METERS=400 CLOSE_ALERT_MINUTES=5 ETA_CHANGE_MINUTES=3
B="http://localhost:$PORT"; AUTH="-u admin:smoke-pass"; JSON="-H Content-Type:application/json"

node server.js > "$TMP/server.log" 2>&1 & PID=$!
trap 'kill $PID ${PID2:-} ${PID3:-} 2>/dev/null; rm -rf "$TMP" ${T2D:-} ${RPD:-}' EXIT
for i in $(seq 1 50); do curl -s "$B/api/config" >/dev/null && break; sleep 0.1; done

pass=0; fail=0
check() { # check "<description>" "<actual>" "<expected substring>"
  if [[ "$2" == *"$3"* ]]; then echo "PASS  $1"; pass=$((pass+1)); else echo "FAIL  $1"; echo "      got: $2"; echo "      want: $3"; fail=$((fail+1)); fi
}
# j '<js expression on o>'  - read JSON from stdin, print eval result
j() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const o=JSON.parse(s);console.log(eval(process.argv[1]))})" "$1"; }
post() { curl -s $JSON -d "$2" "$B$1"; }
apost() { curl -s $AUTH $JSON -d "${2:-{\}}" "$B$1"; }

echo "== Entry points (no role picker), branding, blank by default"
HOMEPAGE=$(curl -s $B/)
check "front page = simple storefront" "$(echo "$HOMEPAGE" | grep -oE 'id="list"|Who&rsquo;s cooking|Track your order' | sort -u | tr '\n' ,)" "Track your order,Who&rsquo;s cooking,id=\"list\","
check "front page: staff logins only in the bottom section (t181)" "$(echo "$HOMEPAGE" | grep -cE 'class="door'),$(echo "$HOMEPAGE" | grep -oE 'id="list"|href="/r"|href="/d"|href="/admin/login"' | tr '\n' ,),$(awk '/id="list"/{l=NR} /class="home-foot-links"/{f=NR} END{print (f>l)?"foot-after-list":"foot-before-list"}' public/index.html)" "0,id=\"list\",href=\"/r\",href=\"/d\",href=\"/admin/login\",,foot-after-list"
check "home restaurant rows: search box, open/closed pickup status, delivery fee, Track your order" "$(grep -c 'id="q"' public/index.html),$(grep -c 'function statusLine' public/index.html | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'delivery`' public/index.html | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'Track your order' public/index.html | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/')" "1,yes,yes,yes"
check "entry pages: /r and /d code login, /admin needs password" "$(for p in /r /d /admin; do curl -s -o /dev/null -w '%{http_code} ' $B$p; done)$(curl -s -o /dev/null -w '%{http_code}' $AUTH $B/admin)" "200 200 401 200"
check "old /restaurants.html forwards to /" "$(curl -s $B/restaurants.html | grep -c "url=/")" "1"
check "t170 home: rows open in place with round +/- (sold-out and paused still respected), cart bar, ready time" "$(grep -c 'aria-expanded' public/index.html | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'data-d="-1"' public/index.html | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'Sold out' public/index.html | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'canOrder' public/index.html | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'id="cart-bar"' public/index.html),$(grep -c 'ready ~' public/index.html | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'menu.html?r=' public/index.html | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/')" "yes,yes,yes,yes,1,yes,yes"
check "t170 home: Share my location is saved for checkout (GPS never leaves the phone until the order); no-account note" "$(grep -c 'DeliveryLoc.save' public/index.html | tr -d ' '),$(grep -c 'getGps' public/index.html | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'No account needed' public/index.html | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'DeliveryLoc.load' public/checkout.html | tr -d ' ')" "1,yes,yes,1"
check "t174 home: compact We come to you (short headline + one line + Share), restaurants listed under it" "$(grep -c 'We come to you' public/index.html),$(grep -c 'We deliver to wherever you are' public/index.html),$(grep -c 'id="sec-title"' public/index.html),$(grep -c 'class="where-row"' public/index.html)" "1,1,1,1"
check "t174 checkout: name and phone come before the map" "$(grep -n 'id="name"' public/checkout.html | head -1 | cut -d: -f1),$(grep -n 'id="phone"' public/checkout.html | head -1 | cut -d: -f1),$(grep -n 'id="map"' public/checkout.html | head -1 | cut -d: -f1)" "46,48,61"
check "t170 customer tiles: logoMono shows the photo or a clean monogram (no emoji); staff pages keep logoInner; theme toggle in the header" "$(grep -c 'function logoInner' public/js/common.js),$(grep -c 'function initThemeButton' public/js/common.js),$(grep -c 'function logoMono' public/js/common.js),$(grep -c 'logoMono' public/menu.html public/index.html | tr '\n' ' '),$(grep -c 'logoInner' public/menu.html public/index.html | tr '\n' ' ')" "1,1,1,public/menu.html:1 public/index.html:1 ,public/menu.html:0 public/index.html:0 "
check "Skip the Line branding + tagline + pill" "$(curl -s $B/js/common.js | grep -oE '>Skip the <b>Line</b><|Festival food, brought to you|Flat \$10 delivery' | sort -u | tr '\n' ,)" ">Skip the <b>Line</b><,Festival food, brought to you,Flat \$10 delivery,"
check "no artsy display font left" "$(cat public/*.html | grep -c 'family=Rye')" "0"
check "track-by-code form (4-digit code + phone)" "$(curl -s $B/order-lookup.html | grep -oE 'id="code"|id="phone"|Find my order|No order found with that code' | sort -u | tr '\n' ,)" "Find my order,No order found with that code,id=\"code\",id=\"phone\","
check "tracking page: 4 big steps from the server, delivery code, live map, token-only link, copy link" "$(grep -c 'o.steps' public/order.html | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'Give this code to your driver' public/order.html),$(grep -c 'code-card' public/order.html),$(grep -c startLiveTracking public/order.html),$(grep -c '/api/track/' public/order.html | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'copy-url' public/order.html | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'Leaflet\|makeMap' public/order.html | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/')" "yes,1,2,1,yes,yes,yes"
check "driver page: earnings, Navigate, Today's run, code step" "$(cat public/driver.html | grep -oE 'Your earnings today|Get directions|Today.s run|data-pick|data-done' | sort -u | wc -l | tr -d ' ')" "5"
check "driver page shows next pickup time and items to pick up" "$(grep -c 'id="pickup-banner"' public/driver.html),$(grep -c 'id="pickup-manifest"' public/driver.html),$(grep -c 'function renderPickupBanner' public/driver.html | tr -d ' ')" "1,1,1"
check "vendor portal: Orders, Prep, Pickup, Menu & settings, kitchen card, Totals, hours, order limit" "$(cat public/restaurant.html | grep -oE 'id="tab-orders"|id="tab-prep"|id="tab-pickup"|id="tab-menu"|id="tab-sales"|Menu &amp; settings|id="k-orders"|id="k-prep"|id="k-pickup"|Start cooking all|data-view="totals"|big-totals|Time now|id="h-open"|id="h-close"|Order limit|orders / hour|In stock|Sold out|Sold today|Sign out' | sort -u | wc -l | tr -d ' ')" "19"

check "kitchen explains scheduled pickup after an early close" "$(grep -c 'Pickup is the scheduled time' public/restaurant.html),$(grep -c 'function pickupExplain' public/restaurant.html)" "1,1"
check "restaurant first-run wizard: name, skippable logo, menu and prices" "$(grep -c 'id="wizard"' public/restaurant.html),$(grep -c 'id="wiz-name"' public/restaurant.html),$(grep -c 'id="wiz-finish"' public/restaurant.html),$(grep -c 'Set up your restaurant' public/restaurant.html)" "1,1,1,1"
check "Orders screen is a kitchen display: ticket grid, big bump, timers, highlighted requests" "$(grep -c 'kds-board' public/restaurant.html),$(grep -c 'kds-ticket' public/restaurant.html),$(grep -c 'kds-bump' public/restaurant.html),$(grep -c 'kds-timer' public/restaurant.html),$(grep -c 'kds-mod' public/restaurant.html),$(grep -c 'data-recall' public/restaurant.html)" "1,1,2,1,1,1"
check "owner screen: per-restaurant cards, Owed to vendor, total owed" "$(cat public/admin.html | grep -oE 'Money<|Sold today|Owed to vendor|Total owed to vendors|/api/admin/owed|Food owed</b> is food sales only.|Back to customer view' | sort -u | wc -l | tr -d ' ')" "7"
check "admin Drivers: team picker + smart split panel; driver page shows team" "$(grep -cE 'data-team=|id="teams"|data-resplit=|Smart split' public/admin.html | tr -d ' '),$(grep -cE 'id="team-note"|smart routing|Smart routing' public/driver.html | tr -d ' ')" "4,2"
check "restaurant page: name field first, demo warning, customer-page link; admin can rename; home page refreshes" "$(grep -cE 'id="p-name"|id="demo-note"|Your name on the home page|View the customer home page' public/restaurant.html | tr -d ' '),$(grep -cE 'data-sched=|data-save=|name="hourly_cap"' public/admin.html | tr -d ' '),$(grep -c 'setInterval' public/index.html | tr -d ' ')" "1,6,1"
check "logo upload on restaurant and admin pages; home cards use the image" "$(grep -cE 'id="logo-file"|id="logo-dot"|resizeLogoFile' public/restaurant.html | tr -d ' '),$(grep -cE 'data-logo=|data-logo-clear=' public/admin.html | tr -d ' '),$(grep -c 'logoMono' public/index.html | tr -d ' '),$(grep -c 'logo-dot img' public/css/style.css | tr -d ' ')" "3,2,1,2"
check "one location button in checkout, GPS reused; tracking page has no manual GPS button after pay" "$(grep -c 'id="gps"' public/checkout.html),$(grep -c DeliveryLoc public/js/common.js | tr -d ' '),$(grep -c askGps public/checkout.html | tr -d ' '),$(grep -cE 'Update with GPS|Drag my pin|id="loc-gps"|id="loc-pin"' public/order.html | tr -d ' ')" "1,1,3,0"
check "menu: tap an item -> bottom sheet with Special requests and Add to cart; notes stay editable in the cart" "$(grep -c 'id="s-note"' public/menu.html),$(grep -c 'id="s-add"' public/menu.html),$(grep -c 'role="dialog"' public/menu.html),$(grep -c 'data-edit-note' public/checkout.html | tr -d ' '),$(grep -c setNote public/js/common.js | tr -d ' ')" "1,1,1,3,1"
check "portal rows have a description box (setup + menu tab); customers see it under the item, clamped to 2 lines" "$(grep -c 'data-sd=' public/restaurant.html),$(grep -c 'data-desc=' public/restaurant.html),$(grep -c 'webkit-line-clamp: 2' public/css/shop.css),$(grep -c 'class="desc"' public/menu.html)" "1,1,1,1"
check "css and js are versioned so phones load the new files" "$(grep -l 'style.css?v=t186' public/*.html | wc -l | tr -d ' '),$(grep -l 'shop.css?v=t186' public/*.html | wc -l | tr -d ' '),$(grep -l 'common.js?v=t186' public/*.html | wc -l | tr -d ' ')" "10,3,13"

# --- t122 phone / tips / PWA ---
check "phone-first css: 17px base type and 48px tap targets" "$(grep -c 'font-size: 17px' public/css/style.css),$(grep -c 'min-height: 48px' public/css/style.css)" "2,23"
check "installable PWA: manifest name, standalone, start_url, theme" "$(curl -s $B/manifest.webmanifest | j '[o.name,o.short_name,o.display,o.start_url,o.theme_color,o.background_color].join("|")')" "SKIP THE LINE|SKIP LINE|standalone|/|#E3262F|#121212"
check "manifest lists 192, 512 and maskable icons" "$(curl -s $B/manifest.webmanifest | j 'o.icons.map(i=>i.sizes+":"+(i.purpose||"")).join(",")')" "192x192:any,512x512:any,192x192:maskable,512x512:maskable"
check "manifest is served as a web app manifest" "$(curl -s -o /dev/null -w '%{http_code}' $B/manifest.webmanifest),$(curl -sI $B/manifest.webmanifest | tr -d '\r' | grep -i '^content-type:' | tr 'A-Z' 'a-z')" "200,content-type: application/manifest+json"
check "PWA icon files are live PNGs at the right sizes" "$(python3 -c "
import struct, urllib.request, os, sys
base = sys.argv[1]
def sz(path):
    data = urllib.request.urlopen(base + path).read()
    if data[:8] != b'\x89PNG\r\n\x1a\n':
        return 'not-png'
    w,h = struct.unpack('>II', data[16:24])
    return '%sx%s' % (w,h)
print(','.join(sz(p) for p in ('/img/icon-192.png','/img/icon-512.png','/img/icon-maskable-192.png','/img/icon-maskable-512.png','/img/icon-180.png')))
" "$B")" "192x192,512x512,192x192,512x512,180x180"
check "service worker is served and has a fetch handler; pages register it" "$(curl -s -o /dev/null -w '%{http_code}' $B/sw.js),$(curl -sI $B/sw.js | tr -d '\r' | grep -i '^content-type:' | tr 'A-Z' 'a-z'),$(grep -c "addEventListener('fetch'" public/sw.js),$(grep -c "serviceWorker.register('/sw.js'" public/js/common.js),$(grep -l 'rel=\"manifest\"' public/*.html | wc -l | tr -d ' '),$(grep -l 'apple-touch-icon' public/*.html | wc -l | tr -d ' ')" "200,content-type: application/javascript; charset=utf-8,1,1,13,13"
check "tracking page auto-shares live location until delivered" "$(grep -c startLiveTracking public/order.html),$(grep -c startLiveTracking public/js/common.js | tr -d ' '),$(grep -c 'id="live-retry"' public/order.html | tr -d ' '),$(grep -c "loc.source === 'live'" src/geo.js | tr -d ' ')" "1,1,1,1"
check "defaults are 5 stops per driver and 10 orders per window" "$(MAX_STOPS_PER_DRIVER= HOURLY_ORDER_CAP= node -e 'const c=require("./src/config"); console.log(c.maxStopsPerDriver+","+c.hourlyOrderCap)')" "5,10"
check "opening hours use Eastern time even if the server clock is UTC" "$(TZ=UTC node -e '
const ev=require("./src/events");
const t=new Date("2026-12-05T01:10:00Z"); // 8:10 PM Eastern
const open=ev.hoursState({hours:{opens:"06:00",closes:"23:30"}},t).open;
const closed=ev.hoursState({hours:{opens:"06:00",closes:"20:00"}},t).open;
console.log(open+","+closed);
')" "true,false"
check "owner screen shows platform revenue and driver payouts" "$(cat public/admin.html | grep -cE 'Delivery fees kept|Driver earnings:')" "2"
check "driver page explains the fee share" "$(grep -c 'of the' public/driver.html),$(grep -c 'delivery fee, plus' public/driver.html)" "1,1"
check "cash-tip note on driver earnings and admin settings" "$(grep -c "Cash tips handed to the driver are 100% the driver" public/driver.html),$(grep -c "Cash tips handed to the driver are 100% the driver" public/admin.html)" "2,1"
check "Campside look: bundled Bricolage + DM Sans fonts (with licences), pill tabs, white cards, receipts table" "$(curl -s $B/css/campside.css | grep -oE "font-family: 'Bricolage Grotesque'|font-family: 'DM Sans'" | sort -u | wc -l | tr -d ' '),$(curl -s $B/css/style.css | grep -oE "\.pills \.on|\.paper \{|table\.plain" | sort -u | wc -l | tr -d ' '),$(curl -s -o /dev/null -w '%{http_code}' $B/fonts/bricolage-600-800-latin.woff2),$(curl -s -o /dev/null -w '%{http_code}' $B/fonts/dmsans-400-500-700-latin.woff2),$(curl -s -o /dev/null -w '%{http_code}' $B/fonts/OFL-Bricolage.txt),$(curl -s -o /dev/null -w '%{http_code}' $B/fonts/OFL-DMSans.txt)" "2,3,200,200,200,200"
check "vendor sign-in: VENDOR PORTAL, restaurant chips, password, no demo password" "$(curl -s $B/r | grep -oE 'Vendor portal|Sign in to manage your menu and orders|id="chips"|id="code" type="text" autocomplete="off"|Sign in<' | sort -u | wc -l | tr -d ' '),$(curl -s $B/r | grep -ciE 'demo|R4M9XT')" "4,0"
check "driver detail: Picked up the food -> code + Delivered (no Accept / Start delivery steps)" "$(cat public/driver.html | grep -oE 'Picked up the food|Ask the customer for their 4-digit code|>Delivered<|‹ Orders|Your earnings|Deliver to|Get directions' | sort -u | wc -l | tr -d ' ')" "7"
check "Campside colour tokens: sage, ink, pink, sun, teal; dark mode follows the phone or the toggle" "$(curl -s $B/css/campside.css | grep -oE -- '--bg: #f1f4ec|--ink: #1b2a2f|--pink: #d6246e|--sun: #f5b82e|--teal: #0f6b6b|prefers-color-scheme: dark|data-theme="dark"' | sort -u | wc -l | tr -d ' '),$(grep -c 'stl-theme' public/js/common.js | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/'),$(grep -l 'campside.css?v=t186' public/*.html | wc -l | tr -d ' '),$(grep -l 'stl-theme' public/*.html | wc -l | tr -d ' ')" "7,yes,13,13"
check "paper and kitchen receipts stay white" "$(curl -s $B/css/style.css | grep -cE '\.paper \{ background: #fff|\.kitchen \{ background: #fff')" "4"
check "html, js and css tell the phone not to cache old copies" "$(curl -sI $B/menu.html | tr -d '\r' | grep -i '^cache-control:' | tr 'A-Z' 'a-z'),$(curl -sI $B/css/style.css | tr -d '\r' | grep -i '^cache-control:' | tr 'A-Z' 'a-z'),$(curl -sI $B/js/common.js | tr -d '\r' | grep -i '^cache-control:' | tr 'A-Z' 'a-z')" "cache-control: no-cache,cache-control: no-cache,cache-control: no-cache"
check "first run: two starter restaurants to pick from" "$(curl -s $B/api/restaurants | j 'o.event.id+":"+o.restaurants.map(r=>r.name+"/"+r.listed).join()')" "this-weekend:Restaurant 1/false,Restaurant 2/false"

echo "== Admin sign-in PAGE (no browser pop-up)"
check "/admin in a browser -> sign-in page" "$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -H 'Accept: text/html' $B/admin | sed 's#http://[^/]*##')" "302 /admin/login?next=%2Fadmin"
check "no Basic-auth pop-up header" "$(curl -s -D - -o /dev/null $B/api/admin/events | grep -ci 'www-authenticate')" "0"
check "sign-in page served" "$(curl -s $B/admin/login | grep -oE 'Owner sign-in|type="password"' | sort -u | tr '\n' ,)" "Owner sign-in,type=\"password\","
check "wrong password refused" "$(curl -s -o /dev/null -w '%{http_code}' $JSON -d '{"password":"nope"}' $B/api/admin-login)" "401"
COOKIE=$(curl -s -D - -o /dev/null $JSON -d '{"password":" smoke-pass "}' $B/api/admin-login | grep -i '^set-cookie' | sed 's/^[^:]*: //; s/;.*//' | tr -d '\r')
check "right password -> HttpOnly sign-in cookie" "$(curl -s -D - -o /dev/null $JSON -d '{"password":"smoke-pass"}' $B/api/admin-login | grep -i '^set-cookie' | grep -oE 'stl_admin=|HttpOnly' | tr '\n' ,)" "stl_admin=,HttpOnly,"
check "cookie opens the hub + admin API" "$(curl -s -o /dev/null -w '%{http_code} ' -H "Cookie: $COOKIE" $B/admin; curl -s -o /dev/null -w '%{http_code}' -H "Cookie: $COOKIE" $B/api/admin/events)" "200 200"
check "forged cookie refused" "$(curl -s -o /dev/null -w '%{http_code}' -H 'Cookie: stl_admin=forged' $B/api/admin/events)" "401"
check "admin API needs login" "$(curl -s -o /dev/null -w '%{http_code}' $B/api/admin/events)" "401"

echo "== Admin: event + empty restaurant slots + QR codes"
check "create event" "$(apost /api/admin/events '{"id":"smoke-weekend","name":"Smoke Test Fest","dates":"test","location":{"lat":40,"lng":-75,"radius_km":5}}' | j 'o.id')" "smoke-weekend"
check "activate event" "$(curl -s $AUTH -X PUT $JSON -d '{"event_id":"smoke-weekend"}' $B/api/admin/active-event | j 'o.active_event_id')" "smoke-weekend"
check "add empty slot 1" "$(apost /api/admin/events/smoke-weekend/slots | j 'o.id+","+(o.name==="")+","+o.menu.length+","+o.fulfillment')" "restaurant-1,true,0,partner"
apost /api/admin/events/smoke-weekend/slots >/dev/null
check "blank slots hidden from customers" "$(curl -s $B/api/restaurants | j 'o.restaurants.length')" "0"
SLOTS=$(curl -s $AUTH $B/api/admin/events/smoke-weekend/slots)
TOKEN=$(echo "$SLOTS" | j 'new URL(o[0].setup_url).searchParams.get("token")')
TOKEN2=$(echo "$SLOTS" | j 'new URL(o[1].setup_url).searchParams.get("token")')
check "QR PNG" "$(curl -s $AUTH -o $TMP/qr.png -w '%{content_type}' $B/api/admin/events/smoke-weekend/slots/restaurant-1/qr.png; head -c 4 $TMP/qr.png | od -An -c | tr -d ' ')" "image/png"
check "QR SVG" "$(curl -s $AUTH $B/api/admin/events/smoke-weekend/slots/restaurant-1/qr.svg | grep -c '<svg')" "1"
check "customer QR (to ordering page)" "$(curl -s $AUTH -o /dev/null -w '%{content_type}' $B/api/admin/qr/customer.png)" "image/png"
RCODE=$(echo "$SLOTS" | j 'o[0].code'); RCODE2=$(echo "$SLOTS" | j 'o[1].code')
check "restaurant login codes (R + 5)" "$(echo "$SLOTS" | j 'o.every(s=>/^R[2-9A-HJKMNP-Z]{5}$/.test(s.code)) && o[0].login_url.includes("/r?token=")')" "true"
check "restaurant code -> their page (menu editor first)" "$(post /api/login "{\"code\":\"${RCODE,,}\"}" | j 'o.type+" "+o.redirect.split("?")[0]')" "restaurant /restaurant.html"
check "wrong code rejected" "$(curl -s -o /dev/null -w '%{http_code}' $JSON -d '{"code":"RZZZZZ"}' $B/api/login)" "401"
check "vendor sign-in: code must match the restaurant chip" "$(curl -s -o /dev/null -w '%{http_code}' $JSON -d "{\"code\":\"$RCODE\",\"restaurant_id\":\"restaurant-2\"}" $B/api/login),$(post /api/login "{\"code\":\"$RCODE\",\"restaurant_id\":\"restaurant-1\"}" | j 'o.type')" "401,restaurant"
check "restaurant QR link /r?token jumps straight in" "$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "$B/r?token=$TOKEN" | sed 's#http://[^/]*##; s#?.*##')" "302 /restaurant.html"
check "QR download header" "$(curl -s $AUTH -D - -o /dev/null "$B/api/admin/events/smoke-weekend/slots/restaurant-1/qr.png?download=1" | grep -ci 'attachment')" "1"

echo "== Restaurant setup page via QR token (no password)"
check "setup starts EMPTY" "$(curl -s "$B/api/setup?token=$TOKEN" | j 'JSON.stringify([o.restaurant.name,o.restaurant.menu.length,o.listed])')" '["",0,false]'
check "bad token rejected" "$(curl -s -o /dev/null -w '%{http_code}' "$B/api/setup?token=not-a-real-token")" "401"
ASSIST=$(post /api/setup/assist "{\"token\":\"$TOKEN\",\"text\":\"burger 12, fries 5, add cheese +1\"}")
check "menu assistant (parser fallback) proposes 3 items" "$(echo "$ASSIST" | j 'o.source+":"+o.items.map(i=>i.name+"="+i.price+"/"+i.category).join("|")')" "parser:Burger=12/Menu|Fries=5/Menu|Add cheese=1/Extras"
MENU=$(echo "$ASSIST" | j 'JSON.stringify(o.items)')
SAVE=$(curl -s -X PUT $JSON -d "{\"token\":\"$TOKEN\",\"name\":\"TEST Grill\",\"logo_text\":\"TG\",\"lat\":40,\"lng\":-75,\"menu\":$MENU}" $B/api/setup)
check "restaurant saves name/logo/menu" "$(echo "$SAVE" | j 'o.restaurant.name+","+o.restaurant.logo_text+","+o.restaurant.menu.map(i=>i.id.replace(/^fries-[a-z0-9]{4}$/,"fries")).join("+")+","+o.listed')" "TEST Grill,TG,burger+fries+add-cheese,true"
check "signing up through the portal marks the restaurant as a partner" "$(echo "$SAVE" | j 'o.restaurant.fulfillment'),$(curl -s $AUTH $B/api/admin/events/smoke-weekend/slots | j 'o.find(s=>s.id==="restaurant-1").fulfillment')" "partner,partner"
check "edit price / delete item" "$(curl -s -X PUT $JSON -d "{\"token\":\"$TOKEN\",\"name\":\"TEST Grill\",\"logo_text\":\"TG\",\"menu\":[{\"id\":\"burger\",\"name\":\"Burger\",\"price\":12.5,\"category\":\"Menu\"},{\"id\":\"fries\",\"name\":\"Fries\",\"price\":5,\"category\":\"Menu\"}]}" $B/api/setup | j 'o.restaurant.menu.map(i=>i.name+"="+i.price).join()')" "Burger=12.5,Fries=5"
check "invalid menu item rejected" "$(curl -s -X PUT $JSON -d "{\"token\":\"$TOKEN\",\"name\":\"TEST Grill\",\"menu\":[{\"name\":\"\",\"price\":-1}]}" $B/api/setup | grep -o 'needs a name' | head -1)" "needs a name"

echo "== Order windows: customers only see OPEN windows"
check "restaurant code -> dashboard once menu is set" "$(post /api/login "{\"code\":\"$RCODE\"}" | j 'o.redirect.split("?")[0]')" "/restaurant.html"
check "listed but window closed" "$(curl -s $B/api/restaurants | j 'o.restaurants.map(r=>r.name+":"+r.open).join()')" "TEST Grill:false"
LOC='"location":{"lat":40,"lng":-74.996,"accuracy_m":8,"source":"gps"}'
ORDER_BASE='"restaurant_id":"restaurant-1","items":[{"id":"burger","qty":2},{"id":"fries","qty":1}],"customer":{"name":"Test Customer","phone":"(555) 123-4567"},"delivery":{"campsite":"B-42","location_note":"blue tent"}'
check "no orders before the restaurant's first window" "$(post /api/orders "{$ORDER_BASE,$LOC}")" "isn't taking orders yet"
check "dashboard via token" "$(curl -s -o /dev/null -w '%{http_code}' "$B/api/restaurant/restaurant-1/dashboard?token=$TOKEN")" "200"
check "token can't open another restaurant" "$(curl -s -o /dev/null -w '%{http_code}' "$B/api/restaurant/restaurant-1/dashboard?token=$TOKEN2")" "403"
check "dashboard page needs password or token" "$(curl -s -o /dev/null -w '%{http_code}' $B/restaurant.html) $(curl -s -o /dev/null -w '%{http_code}' "$B/restaurant.html?token=$TOKEN")" "401 200"
WIN=$(curl -s -X POST -H "X-Restaurant-Token: $TOKEN" "$B/api/restaurant/restaurant-1/window/open")
BATCH=$(echo "$WIN" | j 'o.id')
# Windows snap to the clock: restaurant-1 closes on the hour, so a tap runs to the next :00 (5-65 min away).
check "restaurant opens window to the next :00 (+30 min prep)" "$(echo "$WIN" | j 'const c=new Date(o.closes_at),len=(c-Date.parse(o.opens_at))/60000;o.status+","+(c.getMinutes()===0&&c.getSeconds()===0)+","+(len>=0&&len<=65)+","+(Date.parse(o.pickup_at)-c)/60000')" "open,true,true,30"
check "customers now see it open" "$(curl -s $B/api/restaurants | j 'o.restaurants[0].open')" "true"

echo "== Checkout validation: location REQUIRED, tip optional"
check "missing location rejected" "$(post /api/orders "{$ORDER_BASE}")" "share your location"
check "invalid lat rejected" "$(post /api/orders "{$ORDER_BASE,\"location\":{\"lat\":999,\"lng\":-75}}")" "missing or invalid"
check "pin outside festival radius rejected" "$(post /api/orders "{$ORDER_BASE,\"location\":{\"lat\":41,\"lng\":-75}}")" "outside our 5 km"
check "bad phone rejected" "$(post /api/orders "{${ORDER_BASE/(555) 123-4567/12},$LOC}")" "phone"
check "unknown item rejected" "$(post /api/orders "{${ORDER_BASE/\"burger\"/\"zzz\"},$LOC}")" "not on this menu"
check "negative tip rejected" "$(post /api/orders "{$ORDER_BASE,$LOC,\"tip_cents\":-5}")" "Tip must be"
check "public config: \$6 business / \$4 driver of the \$10 fee" "$(curl -s $B/api/config | j '[o.delivery_fee_cents,o.platform_delivery_cut_cents,o.driver_delivery_share_cents].join()')" "1000,600,400"
check "quote: no tip -> 29.00 + 10.00 = 39.00" "$(post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"burger","qty":2},{"id":"fries","qty":1}]}' | j '[o.subtotal_cents,o.delivery_fee_cents,o.tip_cents,o.total_cents].join()')" "3000,1000,0,4000"
check "quote: \$5 tip split 50/50" "$(post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"fries","qty":1}],"tip_cents":500}' | j '[o.tip_cents,o.tip_driver_cents,o.tip_restaurant_cents,o.total_cents].join()')" "500,250,250,2000"
check "config lists 10/20/30 percent tip buttons" "$(curl -s $B/api/config | j 'o.tip_percents.join()')" "10,20,30"
check "checkout has 10%, 20%, 30%, No tip and Custom amount buttons" "$(grep -c 'data-tip-pct' public/checkout.html),$(grep -c 'No tip' public/checkout.html),$(grep -c 'Custom amount' public/checkout.html)" "2,3,1"
check "quote: 10% tip of \$30 food is \$3, still split 50/50" "$(post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"burger","qty":2},{"id":"fries","qty":1}],"tip_cents":300}' | j '[o.subtotal_cents,o.tip_cents,o.tip_driver_cents,o.tip_restaurant_cents,o.total_cents].join()')" "3000,300,150,150,4300"
check "quote: 20% tip of \$30 food is \$6, still split 50/50" "$(post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"burger","qty":2},{"id":"fries","qty":1}],"tip_cents":600}' | j '[o.subtotal_cents,o.tip_cents,o.tip_driver_cents,o.tip_restaurant_cents,o.total_cents].join()')" "3000,600,300,300,4600"
check "quote: 30% tip of \$30 food is \$9, still split 50/50" "$(post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"burger","qty":2},{"id":"fries","qty":1}],"tip_cents":900}' | j '[o.subtotal_cents,o.tip_cents,o.tip_driver_cents,o.tip_restaurant_cents,o.total_cents].join()')" "3000,900,450,450,4900"
# ---- t170: one restaurant per order (server) + default tip (checkout) + premium customer look ----
check "one restaurant per order: a quote with a line from another restaurant is refused" "$(post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"burger","qty":1,"restaurant_id":"restaurant-1"},{"id":"burger","qty":1,"restaurant_id":"restaurant-2"}]}')" "ONE_RESTAURANT"
check "one restaurant per order: placing an order that mixes restaurants is refused (400, nothing created)" "$(curl -s -o /dev/null -w '%{http_code}' $JSON -d "{$ORDER_BASE,$LOC,\"items\":[{\"id\":\"burger\",\"qty\":1,\"restaurant_id\":\"restaurant-2\"}]}" $B/api/orders),$(post /api/orders "{$ORDER_BASE,$LOC,\"items\":[{\"id\":\"burger\",\"qty\":1,\"restaurant_id\":\"restaurant-2\"}]}" | j 'o.code')" "400,ONE_RESTAURANT"
check "one restaurant per order: lines tagged with the order's own restaurant still price normally" "$(post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"burger","qty":2,"restaurant_id":"restaurant-1"},{"id":"fries","qty":1,"restaurant_id":"restaurant-1"}]}' | j 'o.subtotal_cents')" "3000"
check "one restaurant per order: untagged lines (older phones) still work" "$(post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"fries","qty":1}]}' | j 'o.subtotal_cents')" "500"
check "one restaurant per order (phone): home hides the other restaurants + All restaurants button; switching asks to clear the cart" "$(grep -c "allback-btn" public/index.html | tr -d ' '),$(grep -c 'ensureSingleRestaurant' public/index.html public/menu.html | tr '\n' ' '),$(grep -c 'function ensureSingleRestaurant' public/js/common.js),$(grep -c 'Clear cart and switch' public/js/common.js)" "2,public/index.html:1 public/menu.html:1 ,1,1"
check "checkout sends the restaurant id on every cart line" "$(grep -c "restaurant_id: rid }" public/checkout.html | tr -d ' ')" "1"
check "default tip: checkout starts on the middle percent chip (20%), never on \$0; No tip + Custom stay" "$(grep -c 'tipMode = pcts\[Math.floor(pcts.length / 2)\]' public/checkout.html | tr -d ' '),$(grep -c 'data-tip="0"' public/checkout.html | tr -d ' '),$(grep -c 'data-tip="custom"' public/checkout.html | tr -d ' ')" "1,1,1"
check "closed-card fix: cart bar hides when the cart is empty, stays (clearly labelled) for a closed restaurant, and redraws on back / tab return / storage" "$(grep -c "Your cart is saved" public/index.html | tr -d ' '),$(grep -cE "pageshow|visibilitychange|'storage'" public/index.html | tr -d ' '),$(grep -c 'id="cart-clear"' public/index.html | tr -d ' ')" "1,3,1"
check "premium customer look: premium.css on the six customer pages, never on staff pages" "$(grep -l 'premium.css' public/*.html | tr '\n' ' ')" "public/about.html public/checkout.html public/index.html public/menu.html public/order-lookup.html public/order.html "
check "premium look has no pink hex (the old --pink name is remapped to the accent) and no old sun-yellow; Inter bundled; sacred geometry tile served" "$(curl -s $B/css/premium.css | grep -ciE '#d6246e|#ff5c9a|#f5b82e'),$(curl -s $B/css/premium.css | grep -c -- '--pink: var(--gold)'),$(curl -s -o /dev/null -w '%{http_code}' $B/fonts/inter-var-latin.woff2),$(curl -s -o /dev/null -w '%{http_code}' $B/img/sacred-geometry.svg)" "0,1,200,200"
check "premium looks A-D are switchable (html data-look) with vivid accents, not the rejected champagne gold" "$(curl -s $B/css/premium.css | grep -c -- '--gold: #E3262F'),$(curl -s $B/css/premium.css | grep -c -- '--gold: #3EEFFF'),$(curl -s $B/css/premium.css | grep -c -- '--gold: #5CE8FF'),$(curl -s $B/css/premium.css | grep -c -- '--gold: #FF7A2E'),$(curl -s $B/css/premium.css | grep -ci c9a96e)" "1,1,1,1,0"
check "same item with different notes stays two lines; same note merges" "$(post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"burger","qty":1,"note":"no mayo"},{"id":"burger","qty":2,"note":"  no   mayo  "},{"id":"burger","qty":1,"note":"Coke"}]}' | j 'o.items.map(i=>i.qty+"x:"+(i.note||"")).join("|")+","+o.subtotal_cents')" "3x:no mayo|1x:Coke,5000"
check "item note is capped at 200 characters" "$(post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"fries","qty":1,"note":"'"$(python3 -c 'print("x"*300)')"'"}]}' | j 'o.items[0].note.length')" "200"

echo "== Batch of 5 orders with sample coordinates (pickup at 40,-75)"
# Stops lie east of the restaurant; 0.001 deg lng ~ 85 m here. Expected closest-first: B, D, A, C, E.
declare -A OFF=([A]=0.012 [B]=0.004 [C]=0.016 [D]=0.008 [E]=0.020)
declare -A TIP=([A]=0 [B]=500 [C]=350 [D]=200 [E]=1000)
declare -A ID TOK CODE
for k in A B C D E; do
  LNG=$(node -e "console.log((-75+${OFF[$k]}).toFixed(6))")
  OPT=true; [[ $k == E ]] && OPT=false   # E opted out of texts
  NOTE=''; [[ $k == C ]] && NOTE=',"note":"no mayo"'
  R=$(post /api/orders "{\"restaurant_id\":\"restaurant-1\",\"items\":[{\"id\":\"burger\",\"qty\":1$NOTE}],\"customer\":{\"name\":\"Customer $k\",\"phone\":\"555000000${#k}\"},\"delivery\":{\"campsite\":\"Site-$k\"},\"location\":{\"lat\":40,\"lng\":$LNG,\"source\":\"pin\"},\"tip_cents\":${TIP[$k]},\"sms_opt_in\":$OPT}")
  ID[$k]=$(echo "$R" | j 'o.order_id'); TOK[$k]=$(echo "$R" | j 'o.token'); CODE[$k]=$(echo "$R" | j 'o.order.delivery_code')
done
echo "== 4-digit delivery codes: shown to the customer, texted to their phone, unique"
check "every order gets a 4-digit code" "$(for k in A B C D E; do [[ ${CODE[$k]} =~ ^[0-9]{4}$ ]] && echo -n ok; done)" "okokokokok"
check "codes unique among open orders" "$(printf '%s\n' ${CODE[A]} ${CODE[B]} ${CODE[C]} ${CODE[D]} ${CODE[E]} | sort -u | wc -l | tr -d ' ')" "5"
CT=$(curl -s $AUTH $B/api/admin/orders/${ID[A]}/notifications | j 'JSON.stringify(o.find(n=>n.kind==="code"))')
check "code texted: 'Skip the Line: your order code is NNNN. Give it to your driver. Track: <link>' (dry-run)" "$(echo "$CT" | j "[o.body.startsWith('Skip the Line: your order code is ${CODE[A]}. Give it to your driver. Track: http'),/\/t\/[a-f0-9]{32}\b/.test(o.body),o.status].join()")" "true,true,dry_run"
check "code text goes out even if updates are off (it's the confirmation)" "$(curl -s $AUTH $B/api/admin/orders/${ID[E]}/notifications | j 'o.map(n=>n.kind).join()')" "code"
check "customer track view shows code + stage 'ordered'" "$(curl -s "$B/api/orders/${ID[B]}?token=${TOK[B]}" | j 'o.delivery_code+","+o.stage')" "${CODE[B]},ordered"
check "track by code + phone -> tracking link" "$(post /api/orders/find "{\"code\":\"${CODE[B]}\",\"phone\":\"(555) 000-0001\"}" | j 'o.status_url')" "/order.html?id=${ID[B]}&token=${TOK[B]}"
check "wrong phone -> No order found" "$(post /api/orders/find "{\"code\":\"${CODE[B]}\",\"phone\":\"5559998888\"}")" "No order found with that code."
check "wrong code -> No order found" "$(post /api/orders/find '{"code":"0000","phone":"5550000001"}')" "No order found with that code."
A_ORDER=$(curl -s "$B/api/orders/${ID[A]}?token=${TOK[A]}")
check "\$0-tip order: total 12.50 + 10 = 22.50, no tip" "$(echo "$A_ORDER" | j '[o.tip_cents,o.tip_driver_cents,o.tip_restaurant_cents,o.total_cents].join()')" "0,0,0,2250"
check "custom \$3.50 tip split 50/50" "$(curl -s "$B/api/orders/${ID[C]}?token=${TOK[C]}" | j '[o.tip_cents,o.tip_driver_cents,o.tip_restaurant_cents,o.total_cents].join()')" "350,175,175,2600"
check "order joins open batch, status placed" "$(echo "$A_ORDER" | j 'o.status+","+o.batch.status+","+o.can_update_location')" "placed,open,true"
check "status page has an ETA before pickup" "$(echo "$A_ORDER" | j 'Boolean(o.eta && o.eta.eta_at)')" "true"
check "customer re-shares location before pickup" "$(post "/api/orders/${ID[C]}/location" "{\"token\":\"${TOK[C]}\",\"location\":{\"lat\":40.0001,\"lng\":-74.984,\"accuracy_m\":12,\"source\":\"gps\"}}" | j 'o.lat+","+o.lng')" "40.0001,-74.984"
check "bad re-share rejected" "$(post "/api/orders/${ID[C]}/location" "{\"token\":\"${TOK[C]}\",\"location\":{\"lat\":\"x\"}}")" "invalid"

DASH=$(curl -s -H "X-Restaurant-Token: $TOKEN" $B/api/restaurant/restaurant-1/dashboard)
check "dashboard slot: open, 5 orders, \$62.50 food" "$(echo "$DASH" | j 'const s=o.slots[0]; [s.status,s.order_count,s.food_revenue_cents].join()')" "open,5,6250"
check "dashboard prep list aggregated" "$(echo "$DASH" | j 'o.slots[0].prep_list.map(p=>p.name+" x"+p.qty).join()')" "Burger x5"
check "kitchen order shows special instructions" "$(echo "$DASH" | j 'o.slots[0].orders.find(x=>x.items.some(i=>i.note)).items[0].note')" "no mayo"
check "customer track view shows the item note" "$(curl -s "$B/api/orders/${ID[C]}?token=${TOK[C]}" | j 'o.items[0].note')" "no mayo"

D1=$(apost /api/admin/drivers '{"name":"Driver One","phone":"5550001111","restaurant_id":"any"}')
apost /api/admin/drivers '{"name":"Driver Two","restaurant_id":"any"}' >/dev/null
DCODE=$(echo "$D1" | j 'o.code')
check "driver gets login code (D + 5) + QR link" "$(echo "$D1" | j '/^D[2-9A-HJKMNP-Z]{5}$/.test(o.code) && o.login_url.includes("/d?token=")')" "true"
DLOGIN=$(post /api/login "{\"code\":\"$DCODE\"}")
DTOK=$(echo "$DLOGIN" | j 'o.token')
check "driver code -> driver page" "$(echo "$DLOGIN" | j 'o.type+" "+o.redirect.split("?")[0]')" "driver /driver.html"
check "driver QR PNG" "$(curl -s $AUTH -o /dev/null -w '%{content_type}' $B/api/admin/drivers/1/qr.png)" "image/png"
check "admin driver form has Add, Save, Deactivate, and a login code field" "$(grep -c 'id="drv-add"' public/admin.html),$(grep -c 'Save driver' public/admin.html),$(grep -c 'data-off=' public/admin.html),$(grep -c 'Login code or PIN' public/admin.html)" "1,1,1,2"
D3=$(apost /api/admin/drivers '{"name":"Extra Driver","phone":"5550003333","restaurant_id":"any","code":"PIN44"}')
D3ID=$(echo "$D3" | j 'o.id')
check "admin can add an extra driver with a custom login code" "$(echo "$D3" | j '[o.name,o.phone,o.code,o.is_active].join()')" "Extra Driver,5550003333,PIN44,true"
check "admin can edit a driver's name, phone, and take them off shift" "$(curl -s $AUTH $JSON -X PUT -d '{"name":"Extra Two","phone":"5550004444","is_available":false}' $B/api/admin/drivers/$D3ID | j '[o.name,o.phone,o.is_available].join()')" "Extra Two,5550004444,false"
check "deactivated driver cannot log in" "$(curl -s $AUTH $JSON -X PUT -d '{"is_active":false}' $B/api/admin/drivers/$D3ID | j 'o.is_active'),$(curl -s -o /dev/null -w '%{http_code}' $JSON -d '{"code":"PIN44"}' $B/api/login)" "false,401"
check "reactivated driver can log in again" "$(curl -s $AUTH $JSON -X PUT -d '{"is_active":true}' $B/api/admin/drivers/$D3ID | j 'o.is_active'),$(post /api/login '{"code":"PIN44"}' | j 'o.type')" "true,driver"
check "admin can remove an extra driver" "$(curl -s $AUTH -X DELETE $B/api/admin/drivers/$D3ID | j 'String(o.deleted)'),$(curl -s $AUTH $B/api/admin/drivers | j "o.some(d=>d.id==$D3ID)")" "$D3ID,false"
check "driver QR link /d?token jumps straight in" "$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "$B/d?token=$DTOK" | sed 's#http://[^/]*##; s#?.*##')" "302 /driver.html"
check "driver page opens with own token, else password" "$(curl -s -o /dev/null -w '%{http_code} ' "$B/driver.html?token=$DTOK")$(curl -s -o /dev/null -w '%{http_code}' $B/driver.html)" "200 401"
DH="-H X-Driver-Token:$DTOK"
dpost() { curl -s $DH $JSON -d "${2:-{\}}" "$B$1"; }
check "driver token sees only themself" "$(curl -s $DH $B/api/drivers | j 'o.map(d=>d.name).join()')" "Driver One"
check "driver token can't open another driver" "$(curl -s -o /dev/null -w '%{http_code}' $DH $B/api/drivers/2/deliveries)" "403"
dpost /api/drivers/1/run '{"restaurant_id":"restaurant-1"}' >/dev/null
check "unassigned driver still sees the team's next pickup time" "$(curl -s $DH $B/api/drivers/1/deliveries | j 'const p=o.next_pickup||{}; [p.restaurant_name,Boolean(p.pickup_at),p.assigned].join()')" "TEST Grill,true,false"

echo "== Window closes -> cooking (30-min prep) -> dispatch + route"
export WINC="$WIN"
CLOSE=$(curl -s -X POST -H "X-Restaurant-Token: $TOKEN" "$B/api/restaurant/restaurant-1/batches/$BATCH/close")
check "close window early -> cooking; cooking start + pickup stay on schedule (:00 / :30)" "$(echo "$CLOSE" | j 'o.status+","+Math.round((Date.parse(o.pickup_at)-Date.parse(o.closes_at))/60000)+","+(o.closes_at===JSON.parse(process.env.WINC).closes_at)+","+(o.pickup_at===JSON.parse(process.env.WINC).pickup_at)+","+new Date(o.pickup_at).getMinutes()')" "cooking,30,true,true,30"
sleep 0.3
# Missed the window -> goes in the NEXT hour slot (not refused). After an early "Close now" that
# slot is the next aligned one (opens at the :00 the closed window was scheduled to end), as a pre-order.
NEXTW=$(curl -s $B/api/restaurants | j 'JSON.stringify(o.restaurants[0].window)')
check "customer told: next window starts where the last one closed" "$(echo "$NEXTW" | j "[o.status,o.next_slot,o.opens_at===$(echo "$CLOSE" | j 'JSON.stringify(o.closes_at)'),new Date(o.closes_at).getMinutes()===0,(Date.parse(o.closes_at)-Date.parse(o.opens_at))/60000<=65,(Date.parse(o.pickup_at)-Date.parse(o.closes_at))/60000].join()")" "upcoming,true,true,true,true,30"
LATE=$(post /api/orders "{$ORDER_BASE,$LOC}")
LATE_ID=$(echo "$LATE" | j 'o.order_id')
check "late order joins the next hour slot" "$(echo "$LATE" | j "[o.window.batch_id!=$BATCH,o.window.status,o.order.status].join()")" "true,upcoming,placed"
NEXT_BATCH=$(echo "$LATE" | j 'o.window.batch_id')
check "dashboard shows it in the next slot" "$(curl -s -H "X-Restaurant-Token: $TOKEN" $B/api/restaurant/restaurant-1/dashboard | j "const s=o.slots.find(x=>x.id==$NEXT_BATCH); s.status+','+s.orders.map(x=>x.id).join()")" "upcoming,$LATE_ID"
ORDERS=$(curl -s $AUTH $B/api/admin/orders)
check "all 5 preparing, one driver (<=6 stops)" "$(echo "$ORDERS" | j "o.filter(x=>x.batch_id==$BATCH).map(x=>x.status+':'+x.driver_id).sort().join()")" "preparing:1,preparing:1,preparing:1,preparing:1,preparing:1"
DEL=$(curl -s $DH $B/api/drivers/1/deliveries)
check "driver never sees delivery codes" "$(echo "$DEL" | grep -c delivery_code)" "0"
check "driver payout = \$4 of the \$10 fee + 50% tip share (B: 4+2.50)" "$(echo "$DEL" | j "o.deliveries.find(x=>x.id==${ID[B]}).payout_cents")" "650"
check "Get directions link per stop" "$(echo "$DEL" | j "o.deliveries.find(x=>x.id==${ID[B]}).nav_url")" "https://www.google.com/maps/dir/?api=1&destination=40,-74.996"
check "driver next pickup is this batch, with items listed" "$(echo "$DEL" | j 'const p=o.next_pickup; const d=o.deliveries.find(x=>x.id=='"${ID[C]}"'); [p.restaurant_name,p.assigned,p.picked_up,Boolean(p.pickup_at),d.items[0].name+d.items[0].qty,d.items[0].note].join()')" "TEST Grill,true,false,true,Burger1,no mayo"
check "step 1: Accept" "$(dpost /api/drivers/1/orders/${ID[B]}/accept | j 'Boolean(o.driver_accepted_at)')" "true"
check "On the way needs pickup first" "$(dpost /api/drivers/1/orders/${ID[B]}/on-the-way)" "Pick up the food first"
check "customer stage while cooking = being_made" "$(curl -s "$B/api/orders/${ID[B]}?token=${TOK[B]}" | j 'o.stage')" "being_made"
check "pickup is allowed before the kitchen marks the batch ready (no hidden button)" "$(grep -c 'has not marked this batch ready' src/routes/driver.js)" "0"
check "Batch ready" "$(curl -s -X POST -H "X-Restaurant-Token: $TOKEN" "$B/api/restaurant/restaurant-1/batches/$BATCH/ready" | j 'o.status')" "ready"
DELR=$(curl -s $DH $B/api/drivers/1/deliveries)
check "kitchen marked ready -> driver sees Ready for pickup and the items per stop" "$(echo "$DELR" | j 'const p=o.next_pickup; const live=o.deliveries.filter(d=>!["delivered","cancelled"].includes(d.status)); [Boolean(p.ready),p.restaurant_name,live.length,live.every(d=>d.items&&d.items.length)].join()')" "true,TEST Grill,5,true"
check "driver page says Ready for pickup" "$(grep -c 'Ready for pickup' public/driver.html | tr -d ' ')" "5"

echo "== Driver picks up the batch: route + ETAs + texts"
dpost /api/drivers/1/location '{"lat":40,"lng":-75}' >/dev/null
PICK=$(dpost /api/drivers/1/batches/$BATCH/pickup)
EXPECTED="${ID[B]},${ID[D]},${ID[A]},${ID[C]},${ID[E]}"
check "stop order closest-first (B,D,A,C,E)" "$(echo "$PICK" | j 'o.route.sort((a,b)=>a.stop-b.stop).map(r=>r.order_id).join()')" "$EXPECTED"
check "ETAs increase along the route" "$(echo "$PICK" | j 'o.route.sort((a,b)=>a.stop-b.stop).every((r,i,a)=>!i||Date.parse(r.eta_at)>Date.parse(a[i-1].eta_at))')" "true"
texts() { curl -s $AUTH "$B/api/admin/orders/$1/notifications"; }
count() { texts "$1" | j "o.filter(n=>n.kind==='$2').length"; }
check "pickup text: stop #, ETA, STOP note, dry-run" "$(texts ${ID[A]} | j 'const n=o.find(n=>n.kind==="pickup"); /stop #3, ETA ~\d+:\d\d/.test(n.body)+","+/Reply STOP/.test(n.body)+","+n.status')" "true,true,dry_run"
check "4 pickup texts (E opted out)" "$(for k in A B C D E; do echo -n "$(count ${ID[$k]} pickup)"; done)" "11110"
check "stop 1 (340 m) got 'driver is close' once" "$(count ${ID[B]} close)$(count ${ID[D]} close)" "10"
OUT=$(curl -s "$B/api/orders/${ID[C]}?token=${TOK[C]}")
check "driver view: stops in delivery order with ETAs + map data" "$(curl -s $DH $B/api/drivers/1/deliveries | j 'o.deliveries.filter(d=>d.status==="out_for_delivery").map(d=>d.route_seq+(d.eta&&d.eta.eta_at?"t":"")).join()+","+(o.driver.lat!=null)')" "1t,2t,3t,4t,5t,true"
check "status page: out, stop #4, live ETA, driver on map" "$(echo "$OUT" | j 'o.status+","+o.eta.stop+","+o.eta.basis+","+Boolean(o.driver_position)')" "out_for_delivery,4,driver GPS,true"
check "after pickup, driver still sees the pickup time and items" "$(curl -s $DH $B/api/drivers/1/deliveries | j 'const p=o.next_pickup; const d=o.deliveries.find(x=>x.id=='"${ID[C]}"'); [p.picked_up,p.assigned,Boolean(p.pickup_at),d.items[0].note].join()')" "true,true,true,no mayo"
check "live location still updates after pickup" "$(post "/api/orders/${ID[C]}/location" "{\"token\":\"${TOK[C]}\",\"location\":{\"lat\":40.0003,\"lng\":-74.984,\"accuracy_m\":10,\"source\":\"live\"}}" | j '[o.lat,o.lng,o.location_source,o.can_update_location].join()')" "40.0003,-74.984,live,true"
check "wrong tracking token cannot update location" "$(post "/api/orders/${ID[C]}/location" "{\"token\":\"wrong\",\"location\":{\"lat\":40.0003,\"lng\":-74.984,\"source\":\"live\"}}")" "not found"
check "driver stop shows item note and latest pin" "$(curl -s $DH $B/api/drivers/1/deliveries | j 'const d=o.deliveries.find(x=>x.id=='"${ID[C]}"'); [d.items[0].note,d.lat,d.nav_url.includes("40.0003,-74.984")].join()')" "no mayo,40.0003,true"
check "customer stage after pickup = on_the_way" "$(curl -s "$B/api/orders/${ID[B]}?token=${TOK[B]}" | j 'o.stage')" "on_the_way"
check "step 3: On the way -> customer sees on_the_way" "$(dpost /api/drivers/1/orders/${ID[B]}/on-the-way | j 'o.stage')$(curl -s "$B/api/orders/${ID[B]}?token=${TOK[B]}" | j '","+o.stage')" "on_the_way,on_the_way"
check "delivered needs the code" "$(dpost /api/drivers/1/orders/${ID[B]}/status '{"status":"delivered"}')" "4-digit code"
check "wrong code refused" "$(dpost /api/drivers/1/orders/${ID[B]}/status '{"status":"delivered","code":"0000"}')" "That code is wrong"
check "dashboard shows Picked up" "$(curl -s -H "X-Restaurant-Token: $TOKEN" $B/api/restaurant/restaurant-1/dashboard | j "o.slots.find(x=>x.id==$BATCH).status_label")" "Picked up"

echo "== Deliveries: ETA re-texts after each drop-off, close warnings once"
n=0
for k in B D A C E; do
  LNG=$(node -e "console.log((-75+${OFF[$k]}).toFixed(6))"); [[ $k == C ]] && LNG=-74.984
  dpost /api/drivers/1/location "{\"lat\":40,\"lng\":$LNG}" >/dev/null   # driver arrives at the stop
  R=$(dpost /api/drivers/1/orders/${ID[$k]}/status "{\"status\":\"delivered\",\"code\":\"${CODE[$k]}\"}")
  n=$((n+1))
  check "deliver stop $n ($k) -> $(( 5-n )) remaining" "$(echo "$R" | j 'o.status+","+o.alerts.remaining')" "delivered,$(( 5-n ))"
done
check "ETA update texts: D=1, A=2, C=3, E=0 (opted out)" "$(for k in D A C E; do echo -n "$(count ${ID[$k]} eta_update)"; done)" "1230"
dpost /api/drivers/1/location '{"lat":40,"lng":-74.98}' >/dev/null; dpost /api/drivers/1/location '{"lat":40,"lng":-74.98}' >/dev/null
check "close warning exactly once per opted-in order" "$(for k in A B C D E; do echo -n "$(count ${ID[$k]} close)"; done)" "11110"
check "live location stops after the order is delivered" "$(post "/api/orders/${ID[C]}/location" "{\"token\":\"${TOK[C]}\",\"location\":{\"lat\":40.0004,\"lng\":-74.984,\"source\":\"live\"}}")" "no longer updating"
check "can_update_location is off once delivered" "$(curl -s "$B/api/orders/${ID[C]}?token=${TOK[C]}" | j 'o.status+","+o.can_update_location')" "delivered,false"
check "opted-out customer got only the code text" "$(texts ${ID[E]} | j 'o.map(n=>n.kind).join()')" "code"
check "customer stage = delivered" "$(curl -s "$B/api/orders/${ID[A]}?token=${TOK[A]}" | j 'o.stage+","+Boolean(o.delivered_at)')" "delivered,true"
check "driver Earned today = 5 x \$4 fee share + tip shares (\$10.25)" "$(curl -s $DH $B/api/drivers/1/deliveries | j 'o.earned_today_cents+","+o.delivered_today')" "3025,5"
check "cash collected on delivery" "$(curl -s "$B/api/orders/${ID[A]}?token=${TOK[A]}" | j 'o.payment_status')" "collected_on_delivery"
check "batch done" "$(curl -s -H "X-Restaurant-Token: $TOKEN" $B/api/restaurant/restaurant-1/dashboard | j "o.slots.find(x=>x.id==$BATCH).status")" "done"

echo "== Tips 50/50"
TIPS=$(curl -s $AUTH $B/api/admin/tips)
# tips: 0 + 500 + 350 + 200 + 1000 = 2050 -> driver 0+250+175+100+500 = 1025, restaurant 1025
check "admin tips per driver (50%)" "$(echo "$TIPS" | j 'o.drivers.find(d=>d.driver_id===1).earned_cents+","+o.total_driver_cents')" "1025,1025"
check "restaurant tip share (50%)" "$(echo "$TIPS" | j 'o.total_restaurant_cents')" "1025"
# Platform $6 x 5 delivered = $30; drivers $4 x 5 + $10.25 tips = $30.25
REV=$(curl -s $AUTH $B/api/admin/owed)
check "platform revenue \$6 x 5 delivered, driver payouts \$4 + 50% tip" "$(echo "$REV" | j '[o.delivered_orders,o.platform_delivery_cut_cents,o.driver_delivery_share_cents,o.platform_revenue_cents,o.driver_fee_cents,o.driver_tip_cents,o.driver_payout_cents].join()')" "5,600,400,3000,2000,1025,3025"
check "driver page tips" "$(curl -s $DH $B/api/drivers/1/deliveries | j 'o.tips.all_time_cents')" "1025"

echo "== Waiting for a driver, cancel, maps, pages"
curl -s -X POST -H "X-Restaurant-Token: $TOKEN" "$B/api/restaurant/restaurant-1/window/open" >/dev/null
W2R=$(post /api/orders "{$ORDER_BASE,$LOC}"); W2=$(echo "$W2R" | j 'o.order_id'); W2TOK=$(echo "$W2R" | j 'o.token'); W2CODE=$(echo "$W2R" | j 'o.order.delivery_code'); W3=$(post /api/orders "{$ORDER_BASE,$LOC}" | j 'o.order_id')
check "restaurant cancels one order" "$(curl -s -X POST -H "X-Restaurant-Token: $TOKEN" "$B/api/restaurant/restaurant-1/orders/$W3/cancel" | j 'o.status')" "cancelled"
dpost /api/drivers/1/availability '{"available":false}' >/dev/null; apost /api/drivers/2/availability '{"available":false}' >/dev/null
B2=$(curl -s $AUTH $B/api/admin/batches | j 'o.find(b=>b.status==="open").id')
check "window reopened = the late order's slot" "$B2" "$NEXT_BATCH"
# Simulate a card checkout still being paid when the window closes (no Stripe key in tests):
node -e "const D=require('better-sqlite3')(process.env.DB_PATH);D.pragma('busy_timeout = 2000');D.prepare(\"UPDATE orders SET payment_status='awaiting_payment' WHERE id=?\").run($LATE_ID)"
apost /api/admin/batches/$B2/close >/dev/null; sleep 0.3
LATE_NOW=$(curl -s $AUTH $B/api/admin/orders | j "JSON.stringify(o.find(x=>x.id==$LATE_ID))")
check "unpaid order moved to the next window, not cancelled" "$(echo "$LATE_NOW" | j "[o.status,o.batch_id!=$B2].join()")" "placed,true"
check "dashboard lists every order + prep summary (cancelled excluded)" "$(curl -s -H "X-Restaurant-Token: $TOKEN" $B/api/restaurant/restaurant-1/dashboard | j "const s=o.slots.find(x=>x.id==$B2); s.orders.length+','+s.prep_list.map(p=>p.name+' x'+p.qty).join('+')")" "2,Burger x2+Fries x1"
check "cap off sales: Stop taking orders" "$(curl -s -H "X-Restaurant-Token: $TOKEN" $JSON -d '{"paused":true}' $B/api/restaurant/restaurant-1/sales | j 'o.paused'),$(curl -s $B/api/restaurants | j 'o.restaurants[0].open+"/"+o.restaurants[0].paused')" "true,false/true"
check "paused restaurant refuses orders" "$(post /api/orders "{$ORDER_BASE,$LOC}")" "Not taking orders right now"
curl -s -H "X-Restaurant-Token: $TOKEN" $JSON -d '{"paused":false}' $B/api/restaurant/restaurant-1/sales >/dev/null
check "dashboard menu edit: price change + item sold out" "$(curl -s -X PUT -H "X-Restaurant-Token: $TOKEN" $JSON -d '{"menu":[{"id":"burger","name":"Burger","price":13,"category":"Menu"},{"id":"fries","name":"Fries","price":5,"category":"Menu","available":false},{"name":"Hot Dog","price":6}]}' $B/api/restaurant/restaurant-1/menu | j 'o.menu.map(m=>m.id+"="+m.price+(m.available?"":"(sold out)")).join()')" "burger=13,fries=5(sold out),hot-dog=6"
check "sold-out item can't be ordered" "$(post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"fries","qty":1}]}')" "sold out"
check "other restaurant's token can't edit this menu" "$(curl -s -o /dev/null -w '%{http_code}' -X PUT -H "X-Restaurant-Token: $TOKEN2" $JSON -d '{"menu":[]}' $B/api/restaurant/restaurant-1/menu)" "403"
check "no driver on shift -> order waits" "$(curl -s $AUTH $B/api/admin/orders | j "String(o.find(x=>x.id==$W2).driver_id)")" "null"
check "admin is warned about unassigned waiting orders" "$(curl -s $AUTH $B/api/admin/owed | j 'o.unassigned.length>=1 && o.unassigned[0].message.indexOf("no driver")>=0')" "true"
check "off-shift driver can still see the waiting ready/cooking order" "$(curl -s $AUTH $B/api/drivers/2/deliveries | j 'o.deliveries.some(d=>d.id=='"$W2"'&&d.claimable)')" "true"
apost /api/drivers/2/availability '{"available":true}' >/dev/null
check "driver back on shift -> auto-assigned" "$(curl -s $AUTH $B/api/admin/orders | j "o.find(x=>x.id==$W2).driver_id")" "2"
check "admin map: drivers, restaurant pin, deliveries" "$(curl -s $AUTH $B/api/admin/map | j 'o.drivers.length+","+o.restaurants.length+","+o.deliveries.length')" "1,1,2"
check "admin hub page links every section" "$(curl -s $AUTH $B/admin.html | grep -oE 'href="#(events|restaurants|orders|map|drivers|storefront|tips|texts|settings)"' | sort -u | wc -l | tr -d ' ')" "9"
SET=$(curl -s $AUTH $B/api/admin/settings)
check "hub settings: fee, 50/50, window/prep, speed" "$(echo "$SET" | j '[o.delivery_fee_cents,o.tip_driver_percent,o.tip_restaurant_percent,o.order_window_minutes,o.prep_minutes,o.driver_speed_kmh].join()')" "1000,50,50,60,30,15"
check "hub settings: business keeps \$6, driver gets \$4 of the fee" "$(echo "$SET" | j '[o.platform_delivery_cut_cents,o.driver_delivery_share_cents].join()')" "600,400"
check "hub settings: key status only (no secrets)" "$(echo "$SET" | j '[o.keys.stripe.set,o.keys.twilio.set,o.keys.twilio.dry_run,o.keys.openai.set].join()'),$(echo "$SET" | grep -c smoke-pass)" "false,false,true,false,0"
echo "== Admin can edit settings (fee, splits, tax, caps); changes apply to new orders only"
check "settings screen is an editable form with a Save button" "$(grep -c 'id=\"settings-form\"' public/admin.html),$(grep -c 'id=\"set-save\"' public/admin.html),$(grep -c '50/50' public/admin.html),$(grep -c 'Tax food + delivery' public/admin.html)" "1,1,2,1"
check "settings start as the env defaults and are marked editable" "$(echo "$SET" | j '[o.editable,o.delivery_fee_cents,o.driver_delivery_share_cents,o.platform_delivery_cut_cents,o.tip_driver_percent,o.tip_in_person_driver_percent,o.tax_rate_percent,o.tax_on,o.max_stops_per_driver,o.hourly_order_cap].join()')" "true,1000,400,600,50,50,0,food,6,10"
check "public config matches those defaults" "$(curl -s $B/api/config | j '[o.delivery_fee_cents,o.driver_delivery_share_cents,o.tip_driver_percent,o.tip_in_person_driver_percent,o.tip_in_person_business_percent,o.tax_rate_percent,o.tax_on].join()')" "1000,400,50,50,50,0,food"
check "settings cannot be changed without admin login" "$(curl -s -o /dev/null -w '%{http_code}' -X PUT -H 'Content-Type: application/json' -d '{"tip_driver_percent":50}' $B/api/admin/settings)" "401"
check "tip split must add up to 100" "$(curl -s $AUTH $JSON -X PUT -d '{"tip_driver_percent":40,"tip_restaurant_percent":40}' $B/api/admin/settings)" "add up to 100"
check "fee shares must add up to the fee" "$(curl -s $AUTH $JSON -X PUT -d '{"delivery_fee_cents":1000,"driver_delivery_share_cents":700,"platform_delivery_cut_cents":400}' $B/api/admin/settings)" "add up to the delivery fee"
# Old delivered order B had a $5 tip at the default 50/50 ($2.50 / $2.50) and a $4 driver fee share.
check "already-placed order keeps the 50/50 tip split after settings change" "$(curl -s $AUTH $JSON -X PUT -d '{"tip_driver_percent":70,"tip_restaurant_percent":30}' $B/api/admin/settings | j 'o.tip_driver_percent'),$(curl -s "$B/api/orders/${ID[B]}?token=${TOK[B]}" | j '[o.tip_cents,o.tip_driver_cents,o.tip_restaurant_cents].join()')" "70,500,250,250"
check "70/30 tip split applies to a new quote" "$(post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"burger","qty":1}],"tip_cents":500}' | j '[o.tip_cents,o.tip_driver_cents,o.tip_restaurant_cents].join()')" "500,350,150"
check "10% tax on food only is its own line (\$2.60 on \$26 food, fee stays \$10)" "$(curl -s $AUTH $JSON -X PUT -d '{"tax_rate_percent":10,"tax_on":"food"}' $B/api/admin/settings >/dev/null; post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"burger","qty":2}]}' | j '[o.subtotal_cents,o.delivery_fee_cents,o.tax_cents,o.tax_on,o.total_cents].join()')" "2600,1000,260,food,3860"
check "10% tax on food plus delivery is \$3.60 on a \$36 base" "$(curl -s $AUTH $JSON -X PUT -d '{"tax_rate_percent":10,"tax_on":"food_and_delivery"}' $B/api/admin/settings >/dev/null; post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"burger","qty":2}]}' | j '[o.tax_cents,o.tax_on,o.total_cents].join()')" "360,food_and_delivery,3960"
check "public config shows the live tax and tip settings" "$(curl -s $B/api/config | j '[o.tax_rate_percent,o.tax_on,o.tip_driver_percent].join()')" "10,food_and_delivery,70"
# Restore defaults so later tests keep the original \$10 / 50/50 / no tax numbers.
curl -s $AUTH $JSON -X PUT -d '{"delivery_fee_cents":1000,"driver_delivery_share_cents":400,"platform_delivery_cut_cents":600,"tip_driver_percent":50,"tip_restaurant_percent":50,"tax_rate_percent":0,"tax_on":"food","max_stops_per_driver":6,"hourly_order_cap":10,"tip_percents":[10,20,30]}' $B/api/admin/settings >/dev/null
check "settings restore back to the defaults" "$(curl -s $AUTH $B/api/admin/settings | j '[o.delivery_fee_cents,o.driver_delivery_share_cents,o.tip_driver_percent,o.tax_rate_percent,o.tax_on].join()')" "1000,400,50,0,food"
check "hub text log lists all texts" "$(curl -s $AUTH $B/api/admin/notifications | j 'o.length>=10 && o.every(n=>n.status==="dry_run")')" "true"
check "checkout is ONE page: cart, tip, location, contact, totals, place order; SMS opt-in" "$(curl -s $B/checkout.html | grep -oE 'id="lines"|id="tips"|id="gps"|id="phone"|id="place"|class="stepper"|data-next|id="sms" checked' | sort -u | tr '\n' ,)" "id=\"gps\",id=\"lines\",id=\"phone\",id=\"place\",id=\"sms\" checked,id=\"tips\","
check "menu shows when the window closes with a live countdown (order by ...)" "$(curl -s $B/js/common.js | grep -oE 'Cooking starts|Driver pickup|data-now' | sort -u | tr '\n' ,)$(grep -c 'Order by' public/menu.html | tr -d ' ')" "Cooking starts,Driver pickup,data-now,1"
check "tracking page after paying" "$(curl -s $B/order.html | grep -c 'Track your order')" "1"
check "vendor portal has Orders, Prep, Pickup, Menu and wizard panes" "$(curl -s "$B/restaurant.html?r=restaurant-1&token=$TOKEN" | grep -oE 'id="pane-orders"|id="pane-prep"|id="pane-pickup"|id="pane-sales"|id="pane-menu"|id="wizard"|\+ Add item<' | sort -u | tr '\n' ,)" "+ Add item<,id=\"pane-menu\",id=\"pane-orders\",id=\"pane-pickup\",id=\"pane-prep\",id=\"pane-sales\",id=\"wizard\","
echo "== Rename a restaurant (e.g. Restaurant 2 -> its real name)"
check "restaurant renames itself" "$(curl -s -X PUT -H "X-Restaurant-Token: $TOKEN2" $JSON -d '{"name":"  TEST Renamed  ","tagline":"tacos"}' $B/api/restaurant/restaurant-2/profile | j 'o.name+","+o.tagline')" "TEST Renamed,tacos"
PNG='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
check "restaurant can upload a small PNG logo" "$(curl -s -X PUT -H "X-Restaurant-Token: $TOKEN2" $JSON -d "{\"image\":\"$PNG\"}" $B/api/restaurant/restaurant-2/profile | j 'o.image.startsWith("data:image/png")'),$(curl -s $B/api/restaurants | j 'o.restaurants.find(r=>r.id==="restaurant-2").image.startsWith("data:image/png")')" "true,true"
check "bad logo type refused" "$(curl -s -X PUT -H "X-Restaurant-Token: $TOKEN2" $JSON -d '{"image":"data:image/gif;base64,R0lGODlhAQABAAAAACw="}' $B/api/restaurant/restaurant-2/profile)" "PNG, JPG, or WebP"
check "oversized logo refused" "$(B="$B" TOKEN2="$TOKEN2" node -e '
const http=require("http");
const data=JSON.stringify({image:"data:image/png;base64,"+"A".repeat(300000)});
const u=new URL(process.env.B+"/api/restaurant/restaurant-2/profile");
const req=http.request({hostname:u.hostname,port:u.port,path:u.pathname,method:"PUT",headers:{"Content-Type":"application/json","Content-Length":Buffer.byteLength(data),"X-Restaurant-Token":process.env.TOKEN2}},res=>{let s="";res.on("data",d=>s+=d);res.on("end",()=>process.stdout.write(s));});
req.end(data);
')" "200 KB or smaller"
check "admin can clear a logo; initials remain the fallback" "$(curl -s $AUTH $JSON -X PUT -d '{"image":""}' $B/api/admin/events/$(curl -s $AUTH $B/api/admin/events | j 'o.active_event_id')/slots/restaurant-2 | j 'o.image||"cleared"'),$(curl -s $B/api/restaurants | j '(o.restaurants.find(r=>r.id==="restaurant-2").image||"") || "none"')" "cleared,none"
check "front page shows the new name (menu coming soon)" "$(curl -s $B/api/restaurants | j 'const r=o.restaurants.find(x=>x.id==="restaurant-2"); r.name+","+r.listed')" "TEST Renamed,false"
check "restaurant card opens before it has a menu (no dead buttons)" "$(curl -s -o /dev/null -w '%{http_code}' $B/api/restaurants/restaurant-2),$(curl -s $B/api/restaurants/restaurant-2 | j 'o.listed+","+o.menu.length+","+o.open'),$(grep -c 'class="store off"' public/index.html),$(grep -c 'Menu coming soon' public/menu.html)" "200,false,0,false,0,1"
check "empty name refused" "$(curl -s -X PUT -H "X-Restaurant-Token: $TOKEN2" $JSON -d '{"name":" "}' $B/api/restaurant/restaurant-2/profile)" "Type your restaurant name"
check "token can't rename another restaurant" "$(curl -s -o /dev/null -w '%{http_code}' -X PUT -H "X-Restaurant-Token: $TOKEN2" $JSON -d '{"name":"x"}' $B/api/restaurant/restaurant-1/profile)" "403"

echo "== Pre-orders before a restaurant's first (scheduled) window"
curl -s -X PUT $JSON -d "{\"token\":\"$TOKEN2\",\"name\":\"TEST Tacos\",\"menu\":[{\"name\":\"Taco\",\"price\":4}]}" $B/api/setup >/dev/null
LATER=$(node -e "const d=new Date(Date.now()+2*3600e3);const p=n=>String(n).padStart(2,'0');console.log(d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+'T'+p(d.getHours())+':'+p(d.getMinutes()))")
EVJSON=$(curl -s $AUTH $B/api/admin/events/smoke-weekend | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const e=JSON.parse(s);e.restaurants[1].window_starts=['$LATER'];console.log(JSON.stringify(e))})")
apost /api/admin/events "$EVJSON" >/dev/null
check "scheduled window shown as pre-order" "$(curl -s $B/api/restaurants | j 'const r=o.restaurants.find(x=>x.id==="restaurant-2"); r.open+","+r.window.status')" "true,upcoming"
PRE=$(post /api/orders "{\"restaurant_id\":\"restaurant-2\",\"items\":[{\"id\":\"taco\",\"qty\":3}],\"customer\":{\"name\":\"Early Bird\",\"phone\":\"5551112222\"},$LOC}")
check "pre-order joins the upcoming window" "$(echo "$PRE" | j 'o.window.status+","+(Date.parse(o.window.opens_at)>Date.now())')" "upcoming,true"
check "dashboard: Upcoming - pre-orders" "$(curl -s -H "X-Restaurant-Token: $TOKEN2" $B/api/restaurant/restaurant-2/dashboard | j 'o.slots[0].status_label+","+o.slots[0].orders.length')" "Upcoming - pre-orders,1"
OPENED=$(curl -s -X POST -H "X-Restaurant-Token: $TOKEN2" $B/api/restaurant/restaurant-2/window/open | j 'o.status')
check "opening the window early brings the pre-orders" "$OPENED,$(curl -s -H "X-Restaurant-Token: $TOKEN2" $B/api/restaurant/restaurant-2/dashboard | j 'o.slots.length+","+o.slots[0].orders.length')" "open,1,1"
echo "== Hourly order cap: a full window rolls new orders to the next one"
check "cap is editable (default 10)" "$(curl -s -H "X-Restaurant-Token: $TOKEN2" $B/api/restaurant/restaurant-2/dashboard | j 'o.restaurant.hourly_cap')$(curl -s -X PUT -H "X-Restaurant-Token: $TOKEN2" $JSON -d '{"hourly_cap":2}' $B/api/restaurant/restaurant-2/profile | j '","+o.hourly_cap')" "10,2"
check "bad cap refused" "$(curl -s -X PUT -H "X-Restaurant-Token: $TOKEN2" $JSON -d '{"hourly_cap":0}' $B/api/restaurant/restaurant-2/profile)" "whole number"
TACO="{\"restaurant_id\":\"restaurant-2\",\"items\":[{\"id\":\"taco\",\"qty\":1}],\"customer\":{\"name\":\"Cap Test\",\"phone\":\"5551113333\"},$LOC}"
OPENB=$(curl -s -H "X-Restaurant-Token: $TOKEN2" $B/api/restaurant/restaurant-2/dashboard | j 'JSON.stringify(o.slots.find(s=>s.status==="open"))')
check "2nd order still fits the open window" "$(post /api/orders "$TACO" | j "o.window.batch_id==$(echo "$OPENB" | j o.id)")" "true"
check "customer told this hour is full" "$(curl -s $B/api/restaurants | j 'const r=o.restaurants.find(x=>x.id==="restaurant-2"); r.window.reason+","+r.window.status+","+(r.window.opens_at===JSON.parse(process.argv[2]||"{}").closes_at)' "$OPENB")" "full,upcoming"
FULL=$(post /api/orders "$TACO")
check "3rd order rolls to the next window (opens when this one closes)" "$(echo "$FULL" | j "[o.window.batch_id!=$(echo "$OPENB" | j o.id),o.window.status,o.window.opens_at===$(echo "$OPENB" | j 'JSON.stringify(o.closes_at)')].join()")" "true,upcoming,true"
check "dashboard shows the next slot" "$(curl -s -H "X-Restaurant-Token: $TOKEN2" $B/api/restaurant/restaurant-2/dashboard | j 'o.slots.map(s=>s.status+":"+s.orders.length).join()')" "upcoming:1,open:2"
curl -s -X PUT -H "X-Restaurant-Token: $TOKEN2" $JSON -d '{"hourly_cap":20}' $B/api/restaurant/restaurant-2/profile >/dev/null
echo "== Opening hours (Menu & hours): enforced for customers"
HR=$(date +%H); HR=$((10#$HR))
hh() { printf '%02d:00' $(( ( $1 % 24 + 24 ) % 24 )); }
rhours() { curl -s -X PUT -H "X-Restaurant-Token: $TOKEN2" $JSON -d "$1" $B/api/restaurant/restaurant-2/profile; }
check "hours saved" "$(rhours "{\"hours\":{\"opens\":\"$(hh $((HR+2)))\",\"closes\":\"$(hh $((HR+3)))\"}}" | j 'o.hours.opens')" "$(hh $((HR+2)))"
check "outside hours: customers see Closed" "$(curl -s $B/api/restaurants | j 'const r=o.restaurants.find(x=>x.id==="restaurant-2"); r.closed_hours+","+r.open+","+(r.window===null)+","+/AM|PM/.test(r.hours.label)')" "true,false,true,true"
check "outside hours: order refused" "$(post /api/orders "$TACO")" "is closed right now"
check "menu page says closed" "$(grep -c 'Closed</b> · opens' public/menu.html),$(grep -c 'closed_hours' public/index.html)" "1,1"
check "bad hours refused" "$(rhours '{"hours":{"opens":"25:00","closes":"14:00"}}')$(rhours '{"hours":{"opens":"09:00","closes":"09:00"}}')" "Pick an opening and a closing time"
check "inside hours: open + order taken" "$(rhours "{\"hours\":{\"opens\":\"$(hh $((HR-1)))\",\"closes\":\"$(hh $((HR+1)))\"}}" >/dev/null; curl -s $B/api/restaurants | j 'const r=o.restaurants.find(x=>x.id==="restaurant-2"); r.closed_hours+","+r.open'),$(post /api/orders "$TACO" | j 'Boolean(o.order && o.order.id)')" "false,true,true"
check "hours past midnight (closes before opens) work" "$(rhours "{\"hours\":{\"opens\":\"$(hh $((HR-1)))\",\"closes\":\"$(hh $((HR-2)))\"}}" >/dev/null; curl -s $B/api/restaurants | j 'o.restaurants.find(x=>x.id==="restaurant-2").closed_hours')" "false"
check "dashboard shows hours" "$(curl -s -H "X-Restaurant-Token: $TOKEN2" $B/api/restaurant/restaurant-2/dashboard | j 'o.restaurant.hours.opens+","+o.restaurant.hours_open')" "$(hh $((HR-1))),true"
check "hours cleared = open any time" "$(rhours '{"hours":null}' | j 'o.hours')" "null"

echo "== Driver 'Today's run' (one restaurant per run)"
check "driver picks today's restaurant" "$(dpost /api/drivers/1/run '{"restaurant_id":"restaurant-2"}' | j 'o.run_restaurant_id')$(curl -s $DH $B/api/drivers/1/deliveries | j '","+o.driver.run_restaurant_id+","+o.restaurants.length')" "restaurant-2,restaurant-2,2"
check "unknown restaurant refused" "$(dpost /api/drivers/1/run '{"restaurant_id":"nope"}')" "Pick one of"
dpost /api/drivers/1/availability '{"available":true}' >/dev/null
check "only matching drivers get a batch" "$(node -e "process.env.DB_PATH='$DB_PATH';process.env.EVENTS_DIR='$EVENTS_DIR';const d=require('./src/dispatch');console.log(d.availableDrivers('restaurant-1').some(x=>x.id===1)+','+d.availableDrivers('restaurant-2').some(x=>x.id===1))" 2>/dev/null | tail -1)" "false,true"
dpost /api/drivers/1/run '{"restaurant_id":null}' >/dev/null; dpost /api/drivers/1/availability '{"available":false}' >/dev/null

echo "== Sales per day + owner 'Owed to each restaurant'"
SALES=$(curl -s -H "X-Restaurant-Token: $TOKEN" $B/api/restaurant/restaurant-1/sales)
check "sales: today with items sold + dollars" "$(echo "$SALES" | j 'const d=o.days[0]; (d.date.length===10)+","+(d.items.find(i=>i.name==="Burger").qty>0)+","+(d.food_cents===o.total.food_cents)')" "true,true,true"
OWED=$(curl -s $AUTH $B/api/admin/owed)
check "owed = 100% of food sales (fees + tips excluded), owner cut 0% flagged" "$(echo "$OWED" | j "const r=o.restaurants.find(x=>x.id==='restaurant-1'); [o.owner_cut_percent,r.food_sales_cents===$(echo "$SALES" | j o.total.food_cents),r.owed_cents===r.food_sales_cents,r.tip_share_cents===$(echo "$SALES" | j o.total.tip_cents),/platform keeps/.test(o.assumption)].join()")" "0,true,true,true,true"
check "owner screen: items sold per restaurant + today" "$(curl -s $AUTH "$B/api/admin/owed?date=today" | j "const r=o.restaurants.find(x=>x.id==='restaurant-1'); (o.date===o.today)+','+(r.items.length>0)+','+(r.items.reduce((n,i)=>n+i.cents,0)===r.food_sales_cents)+','+o.all_days.includes(o.today)")" "true,true,true,true"
check "owed for one day" "$(curl -s $AUTH "$B/api/admin/owed?date=$(echo "$SALES" | j 'o.days[0].date')" | j "o.restaurants.find(x=>x.id==='restaurant-1').owed_cents===$(echo "$SALES" | j 'o.days[0].food_cents')")" "true"
check "owed is split per vendor (name, orders, food owed, tip share) plus a grand total" "$(echo "$OWED" | j 'o.restaurants.length>=2 && o.restaurants.every(r=>r.id && r.owed_cents>=0 && r.tip_share_cents>=0 && r.orders>=0) && o.total_owed_cents>=0')" "true"
check "admin owed page has a per-vendor table" "$(grep -c 'Owed to each vendor' public/admin.html),$(grep -c 'owed-split' public/admin.html),$(grep -c 'Food owed' public/admin.html)" "1,1,4"

echo "== Adding a 3rd and 4th restaurant (each gets a kitchen, window, money row, and driver team)"
EVID=$(curl -s $AUTH $B/api/admin/events | j 'o.active_event_id')
S3=$(curl -s $AUTH $JSON -d '{}' $B/api/admin/events/$EVID/slots)
S4=$(curl -s $AUTH $JSON -d '{}' $B/api/admin/events/$EVID/slots)
check "new slots are restaurant-3 and restaurant-4 with their own login and kitchen URLs" "$(echo "$S3" | j 'o.id+","+Boolean(o.login_url)+","+Boolean(o.dashboard_url)+","+Boolean(o.setup_url)'),$(echo "$S4" | j 'o.id')" "restaurant-3,true,true,true,restaurant-4"
check "new restaurants get balanced window waves (:00 then :30)" "$(echo "$S3" | j 'o.window_offset'),$(echo "$S4" | j 'o.window_offset')" "0,30"
T3=$(echo "$S3" | j 'o.login_url.split("token=")[1]')
T4=$(echo "$S4" | j 'o.login_url.split("token=")[1]')
curl -s -X PUT -H "X-Restaurant-Token: $T3" $JSON -d '{"name":"Gillians","menu":[{"name":"Fish Sandwich","price":11,"description":"fried fish"}]}' $B/api/restaurant/restaurant-3/menu >/dev/null
curl -s -X PUT -H "X-Restaurant-Token: $T3" $JSON -d '{"name":"Gillians"}' $B/api/restaurant/restaurant-3/profile >/dev/null
curl -s -X PUT -H "X-Restaurant-Token: $T4" $JSON -d '{"name":"Lake Fries","menu":[{"name":"Loaded Fries","price":8,"description":"cheese and gravy"}]}' $B/api/restaurant/restaurant-4/menu >/dev/null
curl -s -X PUT -H "X-Restaurant-Token: $T4" $JSON -d '{"name":"Lake Fries"}' $B/api/restaurant/restaurant-4/profile >/dev/null
check "kitchen dashboards exist for the new restaurants" "$(curl -s -o /dev/null -w '%{http_code}' -H "X-Restaurant-Token: $T3" $B/api/restaurant/restaurant-3/dashboard),$(curl -s -o /dev/null -w '%{http_code}' -H "X-Restaurant-Token: $T4" $B/api/restaurant/restaurant-4/dashboard)" "200,200"
check "home and public API list all four named restaurants" "$(curl -s $B/api/restaurants | j 'o.restaurants.map(r=>r.id).join(",")+":"+o.restaurants.find(r=>r.id==="restaurant-3").name+":"+o.restaurants.find(r=>r.id==="restaurant-4").name')" "restaurant-1,restaurant-2,restaurant-3,restaurant-4:Gillians:Lake Fries"
check "admin teams include a row for every named restaurant" "$(curl -s $AUTH $B/api/admin/teams | j 'o.restaurants.map(r=>r.id).join(",")')" "restaurant-1,restaurant-2,restaurant-3,restaurant-4"
check "owed-to-vendors has a row for each of the four restaurants plus a grand total" "$(curl -s $AUTH $B/api/admin/owed | j 'o.restaurants.map(r=>r.id).join(",")+":"+o.restaurants.length+":"+(typeof o.total_owed_cents==="number")')" "restaurant-1,restaurant-2,restaurant-3,restaurant-4:4:true"
# Put a driver on Gillians' team first, then open the window, place two orders, close, bump tickets.
ND=$(curl -s $AUTH $JSON -d '{"name":"Ezra","restaurant_id":"restaurant-3"}' $B/api/admin/drivers)
EID=$(echo "$ND" | j 'o.id')
check "a driver can be teamed to the new restaurant" "$(echo "$ND" | j 'String(o.run_restaurant_id||o.team_restaurant_id||"")')" "restaurant-3"
curl -s $AUTH $JSON -d '{"available":true}' $B/api/drivers/$EID/availability >/dev/null
curl -s -X POST -H "X-Restaurant-Token: $T3" $B/api/restaurant/restaurant-3/window/open >/dev/null
ITEM3=$(curl -s $B/api/restaurants/restaurant-3 | j 'o.menu[0].id')
G1=$(curl -s $JSON -d "{\"restaurant_id\":\"restaurant-3\",\"items\":[{\"id\":\"$ITEM3\",\"qty\":2,\"note\":\"no mayo\"}],\"customer\":{\"name\":\"Alex Gillian\",\"phone\":\"5550300001\"},\"delivery\":{\"campsite\":\"G-1\"},\"location\":{\"lat\":40.02,\"lng\":-74.99,\"source\":\"pin\"}}" $B/api/orders | j 'o.order_id')
G2=$(curl -s $JSON -d "{\"restaurant_id\":\"restaurant-3\",\"items\":[{\"id\":\"$ITEM3\",\"qty\":1}],\"customer\":{\"name\":\"Sam Lakes\",\"phone\":\"5550300002\"},\"delivery\":{\"campsite\":\"G-2\"},\"location\":{\"lat\":40.021,\"lng\":-74.991,\"source\":\"pin\"}}" $B/api/orders | j 'o.order_id')
GBATCH=$(curl -s -H "X-Restaurant-Token: $T3" $B/api/restaurant/restaurant-3/dashboard | j 'o.slots.find(s=>s.status==="open").id')
curl -s -X POST -H "X-Restaurant-Token: $T3" $B/api/restaurant/restaurant-3/batches/$GBATCH/close >/dev/null
check "bump one Gillians ticket to ready" "$(curl -s -X POST -H "X-Restaurant-Token: $T3" $JSON -d '{"ready":true}' $B/api/restaurant/restaurant-3/orders/$G1/ready | j 'o.ready_for_pickup+","+o.batch_status')" "true,cooking"
check "undo brings that ticket back onto the board" "$(curl -s -X POST -H "X-Restaurant-Token: $T3" $JSON -d '{"ready":false}' $B/api/restaurant/restaurant-3/orders/$G1/ready | j 'o.ready_for_pickup+","+o.batch_status')" "false,cooking"
curl -s -X POST -H "X-Restaurant-Token: $T3" $JSON -d '{"ready":true}' $B/api/restaurant/restaurant-3/orders/$G1/ready >/dev/null
check "bumping the last ticket marks the window ready for pickup" "$(curl -s -X POST -H "X-Restaurant-Token: $T3" $JSON -d '{"ready":true}' $B/api/restaurant/restaurant-3/orders/$G2/ready | j 'o.ready_for_pickup+","+o.batch_status')" "true,ready"
DE=$(curl -s $AUTH $B/api/drivers/$EID/deliveries)
check "that driver has a Gillians section with ready orders and items" "$(echo "$DE" | j 'const r=(o.runs||[]).find(x=>x.restaurant_id==="restaurant-3")||{}; const d=o.deliveries.filter(x=>x.restaurant_id==="restaurant-3"); [Boolean(r.restaurant_id),Boolean(r.ready||d.some(x=>x.ready_for_pickup||x.batch_status==="ready")),d.length,d.every(x=>x.items&&x.items.length)].join()')" "true,true,2,true"
check "KDS dashboard tickets include the special request and ready flags" "$(curl -s -H "X-Restaurant-Token: $T3" $B/api/restaurant/restaurant-3/dashboard | j 'const s=o.slots.find(x=>x.id=='$GBATCH'); const a=s.orders.find(x=>x.id=='$G1'); [s.status,a.ready_for_pickup,a.items.some(i=>i.note==="no mayo")].join()')" "ready,true,true"


check "restaurant can't read another's sales" "$(curl -s -o /dev/null -w '%{http_code}' -H "X-Restaurant-Token: $TOKEN2" $B/api/restaurant/restaurant-1/sales)" "403"

check "customer pages served" "$(for p in / /restaurants.html /menu.html /checkout.html /order.html /setup.html; do curl -s -o /dev/null -w '%{http_code} ' $B$p; done)" "200 200 200 200 200 200"
check "admin/driver pages need login" "$(for p in /admin.html /driver.html; do curl -s -o /dev/null -w '%{http_code} ' $B$p; done)" "401 401"

echo "== Tracking e2e: order -> kitchen ready -> driver pickup (no separate accept) -> delivered"
check "e2e: after the window closed, tracking shows Being made" "$(curl -s "$B/api/orders/${W2}?token=${W2TOK}" | j 'o.stage')" "being_made"
check "e2e: tracking page polls every few seconds" "$(grep -c 'setInterval' public/order.html),$(grep -c ', 4000)' public/order.html)" "1,1"
echo "== t172: token-only tracking link, 4 customer steps, restaurant logo link"
check "t172 track by token alone: same order, 4 steps (Ordered / Being made / Picked up and on the way / Delivered), logo fields present" "$(curl -s "$B/api/track/${W2TOK}" | j '[o.id=='$W2',o.steps.length,o.steps.map(s=>s.key).join("+"),o.steps.map(s=>s.label).join("|"),o.progress>=0&&o.progress<=3,o.track_url==="/t/'$W2TOK'","restaurant_logo" in o].join()')" "true,4,ordered+being_made+on_the_way+delivered,Ordered|Being made|Picked up and on the way|Delivered,true,true,true"
check "t172 a wrong or short token finds nothing (404, no order data)" "$(curl -s -o /dev/null -w '%{http_code} ' "$B/api/track/00000000000000000000000000000000"; curl -s -o /dev/null -w '%{http_code} ' "$B/api/track/abc"; curl -s -o /dev/null -w '%{http_code} ' "$B/api/track/${W2TOK}x"; curl -s -o /dev/null -w '%{http_code}' "$B/api/orders/${W2}?token=wrong")" "404 404 404 404"
check "t172 /t/<token> serves the tracking page (no login), and the page uses the token route" "$(curl -s -o /dev/null -w '%{http_code}' "$B/t/${W2TOK}"),$(curl -s "$B/t/${W2TOK}" | grep -c 'Track your order')" "200,1"
check "t172 tracking page: restaurant + drop-off pins, driver dot, notes for what is missing, live updates" "$(grep -c 'restaurant_pin' public/order.html | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'driver_position' public/order.html | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'driver_location' public/order.html | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'map-notes' public/order.html | sed 's/^[1-9][0-9]*$/yes/')" "yes,yes,yes,yes"
check "t172 logo link: https accepted, http/javascript/space refused, cleared again" "$(for v in 'https://example.com/logo.png' 'http://example.com/logo.png' 'javascript:alert(1)' 'https://exa mple.com/x.png'; do curl -s -X PUT -H "X-Restaurant-Token: $TOKEN2" $JSON -d "{\"image\":\"$v\"}" $B/api/restaurant/restaurant-2/profile | j '(o.image||o.error||"?").slice(0,12)'; done | tr '\n' ','),$(curl -s -X PUT -H "X-Restaurant-Token: $TOKEN2" $JSON -d '{"image":""}' $B/api/restaurant/restaurant-2/profile | j 'o.image===""')" "https://exam,Use a PNG, J,Use a PNG, J,Use a PNG, J,,true"
curl -s -X POST -H "X-Restaurant-Token: $TOKEN" "$B/api/restaurant/restaurant-1/batches/$B2/ready" >/dev/null
D2CODE=$(curl -s $AUTH $B/api/admin/drivers | j 'o.find(d=>d.id===2).code')
D2TOK=$(post /api/login "{\"code\":\"$D2CODE\"}" | j 'o.token')
PICK2=$(curl -s -H "X-Driver-Token:$D2TOK" $JSON -d '{}' "$B/api/drivers/2/batches/$B2/pickup")
check "e2e: pickup without a prior Accept still marks the food picked up" "$(echo "$PICK2" | j 'o.picked_up')" "1"
check "e2e: tracking shows Picked up, on the way right after pickup" "$(curl -s "$B/api/orders/${W2}?token=${W2TOK}" | j 'o.stage+","+o.status')" "on_the_way,out_for_delivery"
DEL2=$(curl -s -H "X-Driver-Token:$D2TOK" $JSON -d "{\"status\":\"delivered\",\"code\":\"$W2CODE\"}" "$B/api/drivers/2/orders/${W2}/status")
check "t172 after delivery the 4-step view is at Delivered (progress 3)" "$(curl -s "$B/api/track/${W2TOK}" | j '[o.progress===3,o.stage==="delivered",o.driver_position===null].join()')" "true,true,true"
check "e2e: after the driver delivers, tracking shows Delivered" "$(echo "$DEL2" | j 'o.status'),$(curl -s "$B/api/orders/${W2}?token=${W2TOK}" | j 'o.stage+","+o.status')" "delivered,delivered,delivered"
echo "== t175: restaurant portal look + pickup location (map pin on the customer tracking map)"
PINPUT() { curl -s -X PUT -H "X-Restaurant-Token: $TOKEN" $JSON -d "$1" $B/api/restaurant/restaurant-1/profile; }
check "t175 portal: Set location saves lat/lng (6 decimals) and returns them" "$(PINPUT '{"lat":40.0030123456,"lng":-74.9990987654}' | j '[o.lat,o.lng].join()')" "40.003012,-74.999099"
check "t175 portal: the dashboard and the customer tracking map get the pin" "$(curl -s -H "X-Restaurant-Token: $TOKEN" $B/api/restaurant/restaurant-1/dashboard | j '[o.restaurant.lat,o.restaurant.lng].join()'),$(curl -s "$B/api/track/${W2TOK}" | j '[o.restaurant_pin.lat,o.restaurant_pin.lng].join()')" "40.003012,-74.999099,40.003012,-74.999099"
check "t175 portal: bad pins refused (out of range, text, one number) and the old pin is kept" "$(for b in '{"lat":999,"lng":-75}' '{"lat":"abc","lng":-75}' '{"lat":40}' '{"lat":40,"lng":""}'; do PINPUT "$b" | j 'o.error?"x":"saved"'; done | tr '\n' ,)$(curl -s "$B/api/track/${W2TOK}" | j 'o.restaurant_pin.lat')" "x,x,x,x,40.003012"
check "t175 admin: slot list shows the pin (lat, lng, has_pin), and Admin can move it" "$(curl -s $AUTH $B/api/admin/events/smoke-weekend/slots | j 'const s=o.find(x=>x.id==="restaurant-1");[s.lat,s.lng,s.has_pin].join()'),$(curl -s -X PUT $AUTH $JSON -d '{"lat":40.0041,"lng":-74.9981}' $B/api/admin/events/smoke-weekend/slots/restaurant-1 | j '[o.lat,o.lng,o.has_pin].join()'),$(curl -s "$B/api/track/${W2TOK}" | j 'o.restaurant_pin.lng')" "40.003012,-74.999099,true,40.0041,-74.9981,true,-74.9981"
check "t175 admin: a bad pin is refused; clearing removes the pin from the tracking map" "$(curl -s -X PUT $AUTH $JSON -d '{"lat":100,"lng":0}' $B/api/admin/events/smoke-weekend/slots/restaurant-1 | j 'o.error?"x":"saved"'),$(PINPUT '{"lat":null,"lng":null}' | j '[o.lat,o.lng].join()'),$(curl -s "$B/api/track/${W2TOK}" | j 'o.restaurant_pin===null')" "x,,,true"
PINPUT '{"lat":40.0030,"lng":-74.9990}' >/dev/null
check "t175 portal markup: logo-style wordmark, 5 bottom tabs incl. Settings, new-order bar, order cards with window/pickup/time left, Set location" "$(grep -c 'id="tab-settings"' public/restaurant.html),$(grep -c 'id="new-bar"' public/restaurant.html),$(grep -c 'class="oc kds-ticket' public/restaurant.html),$(grep -c 'oc-times' public/restaurant.html | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'id="loc-gps"' public/restaurant.html),$(grep -c 'id="loc-map"' public/restaurant.html),$(grep -c 'class="pbrand"' public/restaurant.html public/r.html | tr '\n' ' ')" "1,1,1,yes,1,1,public/restaurant.html:1 public/r.html:1 "
check "t175 portal.css is loaded ONLY by the restaurant pages, and every rule is scoped to body.portal" "$(grep -l 'portal.css' public/*.html | tr '\n' ' '),$(node scripts/portal-scope-check.js)" "public/r.html public/restaurant.html public/setup.html ,ok"
check "t175 driver and admin pages do not load the portal look" "$(grep -c 'portal.css' public/driver.html public/d.html public/admin.html public/admin-login.html | tr '\n' ' ')" "public/driver.html:0 public/d.html:0 public/admin.html:0 public/admin-login.html:0 "
check "t175 admin restaurant card has Map pin fields + Set location here" "$(grep -c 'name="pin_lat"' public/admin.html | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'data-pin-gps' public/admin.html | sed 's/^[1-9][0-9]*$/yes/')" "yes,yes"
echo "== Driver pickup regression: the ready batch always has a button, one tap picks up, then Delivered (no hidden accept)"
check "driver LIST has the big Picked up the food + Delivered buttons (not only the detail page)" "$(grep -c 'data-pick=\"\${bid}\"' public/driver.html),$(grep -c 'deliverBox(o) : ' public/driver.html),$(grep -c "\$('jobs').onclick = onAction" public/driver.html),$(grep -c 'Start delivery\|Accept order\|Take this order' public/driver.html)" "1,1,1,0"
RP=$((PORT+2)); RPD=$(mktemp -d); mkdir -p "$RPD/events"; cp data/events/_template.json "$RPD/events/"
( unset RENDER_EXTERNAL_URL SEED_DEMO; ADMIN_PASSWORD=smoke-pass BASE_URL="http://localhost:$RP" NOTIFY_DRY_RUN=1 PORT=$RP DB_PATH="$RPD/t.db" EVENTS_DIR="$RPD/events" exec node server.js > "$RPD/log" 2>&1 ) & PID3=$!
for i in $(seq 1 50); do curl -s "http://localhost:$RP/api/config" >/dev/null && break; sleep 0.1; done
RU="http://localhost:$RP"; RA="-u admin:smoke-pass"
curl -s $RA $JSON -d '{"name":"Pat"}' $RU/api/admin/drivers >/dev/null
RCODE=$(curl -s $RA $RU/api/admin/drivers | j 'o[0].code'); RTOK=$(curl -s $JSON -d "{\"code\":\"$RCODE\"}" $RU/api/login | j 'o.token'); RDID=$(curl -s $RA $RU/api/admin/drivers | j 'o[0].id')
curl -s -H "X-Driver-Token:$RTOK" $JSON -d '{"available":false}' $RU/api/drivers/$RDID/availability >/dev/null
RORD=$(curl -s $JSON -d '{"restaurant_id":"restaurant-1","items":[{"id":"smash-burger","qty":1}],"customer":{"name":"Reg","phone":"(555) 333-4444"},"delivery":{"campsite":"R-1"},"location":{"lat":40,"lng":-75,"source":"pin"}}' $RU/api/orders)
echo "$RORD" | grep -q '"order_id"' || { echo "FAIL  driver pickup regression: could not place the order: $RORD"; exit 1; }
ROID=$(echo "$RORD" | j 'o.order_id'); RCODE4=$(echo "$RORD" | j 'o.order.delivery_code'); RBATCH=$(echo "$RORD" | j 'o.window.batch_id')
check "open-window order is already on the driver list (no wait for close or kitchen ready)" "$(curl -s -H "X-Driver-Token:$RTOK" $RU/api/drivers/$RDID/deliveries | j 'const d=o.deliveries.find(x=>x.id=='$ROID'); !!d+","+(d.batch_id=='$RBATCH')+","+(d.batch_status||"")')" "true,true,open"
check "the driver list always draws the Picked up the food button, with a note if the kitchen is not ready" "$(grep -c 'You can still pick it up' public/driver.html),$(grep -c 'data-pick="\${bid}"' public/driver.html)" "1,1"
RPK=$(curl -s -H "X-Driver-Token:$RTOK" -X POST $RU/api/drivers/$RDID/batches/$RBATCH/pickup)
check "pickup works before the kitchen marks the batch ready" "$(echo "$RPK" | j 'o.picked_up')" "1"
check "one tap picks up, even for an off-shift driver (no Accept, no Go-on-shift detour)" "$(echo "$RPK" | j 'o.picked_up'),$(curl -s -H "X-Driver-Token:$RTOK" $RU/api/drivers/$RDID/deliveries | j 'o.driver.is_available')" "1,true"
check "picked up = on the way: no separate Start delivery step" "$(curl -s -H "X-Driver-Token:$RTOK" $RU/api/drivers/$RDID/deliveries | j 'const d=o.deliveries.find(x=>x.id=='$ROID'); d.status+","+!!d.on_the_way_at')" "out_for_delivery,true"
check "customer tracking says on the way after the pickup tap" "$(curl -s $RA $RU/api/admin/orders | j 'o.find(x=>x.id=='$ROID').status')" "out_for_delivery"
check "Delivered with the 4-digit code finishes it" "$(curl -s -H "X-Driver-Token:$RTOK" $JSON -d "{\"status\":\"delivered\",\"code\":\"$RCODE4\"}" $RU/api/drivers/$RDID/orders/$ROID/status | j 'o.status')" "delivered"
check "ready food can be claimed by a driver from another team (a team never hides ready food)" "$(DB_PATH="$RPD/c.db" EVENTS_DIR="$RPD/events" node -e "
const {db}=require('./src/db'); const d=require('./src/dispatch');
db.prepare(\"INSERT INTO drivers (name, run_restaurant_id, is_available) VALUES ('Team A','restaurant-1',1)\").run();
const o={restaurant_id:'restaurant-1',status:'preparing',driver_id:null};
const other={id:99,run_restaurant_id:'restaurant-2'};
console.log([d.canClaim(other,o,'cooking'),d.canClaim(other,o,'ready'),d.canClaim(other,{...o,driver_id:5},'ready')].join());")" "false,true,false"
IMG='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
check "menu item photo is kept (small png/jpeg/webp only), junk is dropped, shown on the customer menu" "$(curl -s $RA $JSON -X PUT -d "{\"replace\":true,\"menu\":[{\"name\":\"Pic\",\"price\":3,\"image\":\"$IMG\"},{\"name\":\"Bad\",\"price\":3,\"image\":\"javascript:alert(1)\"}]}" $RU/api/restaurant/restaurant-1/menu | j 'o.menu.map(m=>m.name+":"+(m.image?"img":"none")).join()'),$(curl -s $RU/api/restaurants/restaurant-1 | j 'o.menu[0].image.slice(0,14)')" "Pic:img,Bad:none,data:image/png"
check "restaurant and setup pages have a big Add photo control that opens the camera or gallery" "$(grep -cF 'accept="image/*"' public/restaurant.html),$(grep -cF 'accept="image/*"' public/setup.html),$(grep -c 'Add photo' public/restaurant.html),$(grep -c 'Add photo' public/setup.html),$(grep -c 'Remove photo' public/restaurant.html)" "2,1,2,1,2"
check "Find photo is a small link on each item, with a bottom sheet and Fill missing photos" "$(grep -c 'Find photo' public/restaurant.html),$(grep -c 'Find photo' public/setup.html),$(grep -c 'Find photo' public/admin.html),$(grep -c 'Fill missing photos' public/restaurant.html),$(grep -c 'Fill missing photos' public/setup.html),$(grep -c 'openStockPhotoPicker' public/js/common.js),$(grep -c 'stock-sheet' public/js/common.js)" "2,1,2,2,1,1,3"
check "stock photo search is refused without a restaurant or admin login" "$(curl -s -o /dev/null -w '%{http_code}' $B/api/stock-photos?q=cheeseburger)" "401"
STOCK_TEST=$(node scripts/stock-photos-test.js 2>/dev/null | tail -1)
check "stock photo search uses Openverse without a key, falls back to Wikimedia, and blocks unknown URLs" "$STOCK_TEST" "stock-photos-test: ok"
FULFILL_TEST=$(node scripts/fulfillment-test.js 2>/dev/null | tail -1)
check "partner vs in-person fulfillment, tip snapshots, and counter pay" "$FULFILL_TEST" "fulfillment-test: ok"
check "item photos are resized client-side to about 800 px JPEG" "$(grep -c 'const max = 800' public/js/common.js),$(grep -c "toDataURL('image/jpeg'" public/js/common.js)" "1,1"
kill $PID3 2>/dev/null; rm -rf "$RPD"
check "service worker is t186, network-first for html/js, skipWaiting + clients.claim, and pages show a Build label" "$(grep -c stl-t186 public/sw.js),$(grep -c skipWaiting public/sw.js),$(grep -c clients.claim public/sw.js),$(grep -c no-store public/sw.js),$(grep -c APP_BUILD public/js/common.js)" "1,2,2,1,2"
echo "== Default password + BASE_URL fallback (second server, nothing set)"
P2=$((PORT+1)); T2D=$(mktemp -d); mkdir -p "$T2D/events"
( unset ADMIN_PASSWORD BASE_URL RENDER_EXTERNAL_URL SEED_DEMO; GOOGLE_SITE_VERIFICATION='<meta name="google-site-verification" content="smokeVerify_123" />' MAX_STOPS_PER_DRIVER=10 HOURLY_ORDER_CAP=20 PORT=$P2 DB_PATH="$T2D/t.db" EVENTS_DIR="$T2D/events" exec node server.js > "$T2D/log" 2>&1 ) & PID2=$!
for i in $(seq 1 50); do curl -s "http://localhost:$P2/api/config" >/dev/null && break; sleep 0.1; done
check "default password change-me works until one is set" "$(curl -s -o /dev/null -w '%{http_code}' $JSON -d '{"password":"change-me"}' http://localhost:$P2/api/admin-login)" "200"
check "QR address learned from the browser, not localhost" "$(curl -s -u admin:change-me -H 'Host: skip-test.example.com' http://localhost:$P2/api/admin/settings | j 'o.base_url+" | "+o.base_url_source')" "http://skip-test.example.com | from your browser address"
check "restaurant QR links use it" "$(curl -s -u admin:change-me http://localhost:$P2/api/admin/events/this-weekend/slots | j 'o[0].login_url.split("/r?")[0]')" "http://skip-test.example.com"
echo "== Demo seed (SEED_DEMO default on): empty starter slots get sample menus, open now"
check "both demo restaurants listed with items + an open window" "$(curl -s http://localhost:$P2/api/restaurants | j 'o.restaurants.map(r=>r.name+":"+r.listed+":"+r.item_count+":"+r.open+":"+r.closed_hours).join()')" "Demo Grill:true:4:true:false,Demo Tacos:true:4:true:false"
check "demo menu loads for the menu page" "$(curl -s http://localhost:$P2/api/restaurants/restaurant-1 | j 'o.menu.map(m=>m.name+" "+m.price).join("|")')" "Smash Burger 12|Chicken Sandwich 11|Fries 5|Lemonade 4"
A2="-u admin:change-me"; U2="http://localhost:$P2"
check "owner saving a real name updates the home page, replaces the demo logo, drops the sample tagline" "$(curl -s $A2 $JSON -X PUT -d '{"name":"Gilligans"}' $U2/api/restaurant/restaurant-1/profile | j 'o.name+"|"+o.logo_text+"|"+(o.tagline||"")+"|"+o.demo'),$(curl -s $U2/api/restaurants | j 'o.restaurants[0].name+"|"+o.restaurants[0].logo_text+"|"+(o.restaurants[0].tagline||"")')" "Gilligans|GI||false,Gilligans|GI|"
MENU=$(curl -s $U2/api/restaurants/restaurant-1 | j 'JSON.stringify(o.menu.concat([{name:"Soda",price:2}]))')
check "adding a real menu item never removes the sample items by itself (nothing is dropped implicitly)" "$(curl -s $A2 $JSON -X PUT -d "{\"menu\":$MENU}" $U2/api/restaurant/restaurant-1/menu | j 'o.menu.map(m=>m.name).join(",")+" samples:"+o.sample_ids.length')" "Smash Burger,Chicken Sandwich,Fries,Lemonade,Soda samples:4"
check "the explicit Remove sample items action removes only the untouched samples" "$(curl -s $A2 $JSON -X POST -d '{}' $U2/api/restaurant/restaurant-1/menu/remove-samples | j 'o.menu.map(m=>m.name).join(",")+" removed:"+o.removed')" "Soda removed:4"
check "setup save keeps every item the owner typed (even one named like a sample, e.g. Fries) with its description" "$(curl -s $A2 $JSON -X PUT -d '{"replace":true,"confirm_drop":true,"menu":[{"name":"Fries","price":4.5,"description":"Salted"},{"name":"Burger","price":9}]}' $U2/api/restaurant/restaurant-1/menu | j 'o.menu.map(m=>m.name+"/"+m.description).join(",")')" "Fries/Salted,Burger/"
check "admin can rename a restaurant from Admin → Restaurants" "$(curl -s $A2 $JSON -X PUT -d '{"name":"Taco Stand"}' $U2/api/admin/events/this-weekend/slots/restaurant-2 | j 'o.name'),$(curl -s $U2/api/restaurants | j 'o.restaurants[1].name+"|"+o.restaurants[1].logo_text')" "Taco Stand,Taco Stand|TS"
check "real name saved together with the stock tagline drops the tagline (home never shows 'rename me')" "$(curl -s $A2 $JSON -X PUT -d '{"name":"Disco Pizza","tagline":"Sample menu - rename me at /r"}' $U2/api/restaurant/restaurant-2/profile | j '"["+o.tagline+"]"'),$(curl -s $U2/api/restaurants | j 'o.restaurants.map(r=>r.name+"|"+r.tagline).join(";")' | grep -c 'rename me')" "[],0"
check "home page: no Restaurant owners / Drivers / Admin links (staff use their own QR codes)" "$(curl -s http://localhost:$P2/ | grep -oE 'href="/r">Restaurant owners|href="/d">Drivers|href="/admin">Admin' | wc -l | tr -d ' ')" "0"
check "Home link on staff pages" "$(for f in d admin-login driver r restaurant admin; do grep -cE 'href="/">‹ (Home|Back to customer view)' public/$f.html; done | tr '\n' ,)" "1,1,1,1,1,1,"
echo "== Driver teams + smart split (second server: demo restaurants, drivers added with no team chosen)"
SP=$(node scripts/team-split-test.js)
check "splitter: balanced counts, one area per driver, never worse than a plain split" "$SP" "sizes [[3,2],[1,3],[3,2,2],[3],[0,0]] | areas 1.3.5.7.9/2.4.6.8.10 | seven 4/3 | loaded 2/4 | one 10 none 0/0 | three 120.121.122/110.111.112/100.101.102 | random worse:0 lost:0 | cap [[10],[10,10],[4,4]] 4/6"
A2="-u admin:change-me"; U2="http://localhost:$P2"
for n in Ann Bo Cy Dee; do curl -s $A2 $JSON -d "{\"name\":\"$n\"}" $U2/api/admin/drivers >/dev/null; done
check "4 new drivers land 2 + 2 on the two restaurants' teams" "$(curl -s $A2 $U2/api/admin/drivers | j 'o.map(d=>d.name+":"+d.team_restaurant_id).join()')" "Ann:restaurant-1,Bo:restaurant-2,Cy:restaurant-1,Dee:restaurant-2"
put2() { curl -s $A2 $JSON -X "$1" -d "$3" "$U2$2"; }
# Orders at restaurant-1: east/west campsites handed in alternating order.
TEAMORD() { curl -s $JSON -d "{\"restaurant_id\":\"$1\",\"items\":[{\"id\":\"$(curl -s $U2/api/restaurants/$1 | j 'o.menu[0].id')\",\"qty\":1}],\"customer\":{\"name\":\"T$3\",\"phone\":\"555${3}0000\"},\"delivery\":{\"campsite\":\"$4\"},\"location\":{\"lat\":$5,\"lng\":$6,\"source\":\"pin\"}}" $U2/api/orders >/dev/null; }
for i in 1 2 3 4; do
  TEAMORD restaurant-1 x 10$i "E$i" "40.000$i" "-74.99$((i+3))"
  TEAMORD restaurant-1 x 20$i "W$i" "39.999$i" "-75.00$((i+3))"
done
TB1=$(curl -s $A2 $U2/api/admin/batches | j 'o.find(b=>b.restaurant_id==="restaurant-1"&&b.status==="open").id')
curl -s $A2 -X POST $U2/api/admin/batches/$TB1/close >/dev/null; sleep 0.5
TM() { curl -s $A2 $U2/api/admin/teams | j "$1"; }
check "restaurant 1's 8 orders split 4 + 4 between ITS two drivers; none to the other team" "$(TM 'const r=o.restaurants.find(x=>x.id==="restaurant-1"),b=r.batches[0];b.drivers.map(d=>d.name+":"+d.stops.length).sort().join()+" unassigned:"+b.unassigned+" r2:"+o.restaurants.find(x=>x.id==="restaurant-2").batches.length')" "Ann:4,Cy:4 unassigned:0 r2:0"
check "each driver got one whole area (all east or all west), stops numbered 1-4" "$(TM 'const b=o.restaurants.find(x=>x.id==="restaurant-1").batches[0];b.drivers.map(d=>[...new Set(d.stops.map(s=>s.campsite[0]))].join("")+d.stops.map(s=>s.stop).join("")).sort().join()')" "E1234,W1234"
check "a driver's own page lists only their 4 stops (smart routing, nearest first)" "$(for id in 1 3; do curl -s $A2 $U2/api/drivers/$id/deliveries | j 'o.deliveries.filter(d=>d.status!=="cancelled").map(d=>d.route_seq).join("")'; done | tr '\n' ' ')" "1234 1234 "
check "split is recorded in the batch notes" "$(TM 'o.restaurants.find(x=>x.id==="restaurant-1").batches[0].route_notes.startsWith("Smart split between 2 team drivers")')" "true"
# Teammate goes off shift -> the other takes all; back on -> back to 4 + 4.
curl -s $A2 $JSON -d '{"available":false}' $U2/api/drivers/3/availability >/dev/null
check "teammate off shift: the remaining team driver gets all 8" "$(TM 'o.restaurants.find(x=>x.id==="restaurant-1").batches[0].drivers.map(d=>d.name+":"+d.stops.length).join()')" "Ann:8"
curl -s $A2 $JSON -d '{"available":true}' $U2/api/drivers/3/availability >/dev/null
check "teammate back on shift: it re-balances 4 + 4 by itself" "$(TM 'o.restaurants.find(x=>x.id==="restaurant-1").batches[0].drivers.map(d=>d.stops.length).sort().join()')" "4,4"
check "admin Re-split deals the batch out again (8 orders)" "$(curl -s $A2 -X POST $U2/api/admin/batches/$TB1/resplit | j 'o.assigned')$(TM 'o.restaurants.find(x=>x.id==="restaurant-1").batches[0].drivers.map(d=>d.stops.length).join()' | sed 's/^/ /')" "8 4,4"
# Restaurant 2: its own team splits 3 orders 2 + 1.
for i in 1 2 3; do TEAMORD restaurant-2 x 30$i "T$i" "40.00$i" "-74.98$i"; done
TB2=$(curl -s $A2 $U2/api/admin/batches | j 'o.find(b=>b.restaurant_id==="restaurant-2"&&b.status==="open").id')
curl -s $A2 -X POST $U2/api/admin/batches/$TB2/close >/dev/null; sleep 0.5
check "restaurant 2's 3 orders split 2 + 1 between Bo and Dee; restaurant 1's drivers get none of them" "$(TM 'const b=o.restaurants.find(x=>x.id==="restaurant-2").batches[0];b.drivers.map(d=>d.name+":"+d.stops.length).sort().join()')" "Bo:2,Dee:1"
# Organizer moves a driver to the other team.
check "admin moves Dee to restaurant 1's team" "$(put2 PUT /api/admin/drivers/4/team '{"restaurant_id":"restaurant-1"}' | j 'o.run_restaurant_id'),$(curl -s $A2 $U2/api/admin/drivers | j 'o.map(d=>d.team_restaurant_id.slice(-1)).join("")')" "restaurant-1,1211"
check "bad team refused" "$(put2 PUT /api/admin/drivers/4/team '{"restaurant_id":"nope"}')" "Pick one of"
put2 PUT /api/admin/drivers/4/team '{"restaurant_id":"restaurant-2"}' >/dev/null
# No team driver on shift for a restaurant -> falls back to a driver with no team.
curl -s $A2 $JSON -d '{"name":"Floater","restaurant_id":"any"}' $U2/api/admin/drivers >/dev/null
for d in 2 4; do curl -s $A2 $JSON -d '{"available":false}' $U2/api/drivers/$d/availability >/dev/null; done
for i in 1 2; do curl -s $A2 -X POST $U2/api/admin/restaurants/restaurant-2/window/open >/dev/null; TEAMORD restaurant-2 x 40$i "F$i" "40.00$i" "-74.97$i"; done
TB3=$(curl -s $A2 $U2/api/admin/batches | j 'o.find(b=>b.restaurant_id==="restaurant-2"&&b.status==="open").id'); curl -s $A2 -X POST $U2/api/admin/batches/$TB3/close >/dev/null; sleep 0.5
check "no team driver on shift: orders fall back to a driver with no team" "$(TM 'const b=o.restaurants.find(x=>x.id==="restaurant-2").batches.find(x=>x.id==='$TB3');b.drivers.map(d=>d.name+":"+d.stops.length).join()+" unassigned:"+b.unassigned')" "Floater:2 unassigned:0"
check "no real SMS from the team tests (dry-run)" "$(curl -s $A2 $U2/api/admin/notifications | j 'o.every(n=>n.status==="dry_run")')" "true"
check "seed never overwrites a renamed restaurant or one with items" "$(node -e "
process.env.SEED_DEMO='1';process.env.DB_PATH='$T2D/t.db';process.env.EVENTS_DIR='$T2D/events';
const ev=require('./src/events');const s=require('./src/demoSeed');const e=ev.getActiveEvent();
ev.updateRestaurant(e.id,'restaurant-1',{name:'My Real Grill',menu:[]});
ev.updateRestaurant(e.id,'restaurant-2',{name:'Restaurant 2',menu:ev.normaliseMenu([{name:'Pie',price:3}])});
console.log(JSON.stringify(s.run())+','+ev.getActiveEvent().restaurants.map(r=>r.name+':'+r.menu.length).join());
process.env.SEED_DEMO='0';ev.updateRestaurant(e.id,'restaurant-1',{name:'Restaurant 1',menu:[]});console.log('off:'+JSON.stringify(s.run()));" 2>/dev/null | tr '\n' ' ')" "[],My Real Grill:0,Restaurant 2:1 off:[]"
echo "== Staggered windows: restaurant 1 closes on the hour, restaurant 2 at half past (fixed clock)"
WT=$(mktemp -d); WA=$(node scripts/window-align-test.js "$WT" 2>/dev/null); rm -rf "$WT"
check "starter slots default to :00 / :30" "$WA" "seed:2 | offsets:0/30"
check "3rd and 4th restaurants share the :00 / :30 waves (3rd joins :00, 4th joins :30)" "$WA" "new slots share waves R3:0 R4:30"
check "demo seed at 6:50 snaps: R1 to 7:00, R2 to 7:30 (+30 min cook)" "$WA" "open@6:50 R1 18:50-19:00/19:30 R2 18:50-19:30/20:00"
check "7:05: R1 cooking, new orders roll into R1 7:00-8:00; R2 still open to 7:30" "$WA" "7:05 R1 next 19:00-20:00/20:30 R2 still 18:50-19:30/20:00 | R1 first batch cooking"
check "missed hours roll into each restaurant's own slot (9:10 -> R1 9-10, R2 8:30-9:30)" "$WA" "9:10 R1 21:00-22:00/22:30 R2 20:30-21:30/22:00 | R2 created 20:30-21:30/22:00"
check "always the very next boundary (6:57 -> 7:00 / 7:30; 7:28 -> 7:30)" "$WA" "tap 6:57 R1 19:00 R2 19:30 | tap 7:00 R1 20:00 | tap 7:28 R2 19:30"
check "manual open at 9:12 runs to 10:00, pickup 10:30" "$WA" "R1 opened 9:12 21:12-22:00/22:30"
check "Close now keeps cooking + pickup on :00/:30 (R1 pickup 10:30, R2 pickup 10:00)" "$WA" "early close R1 cooking 21:12-22:00/22:30 R2 cooking 20:30-21:30/22:00"
check "after an early close, orders pre-order into the next aligned window" "$WA" "after early close R1 next 22:00-23:00/23:30 upcoming R2 next 21:30-22:30/23:00 upcoming | 10:01 R1 22:00-23:00/23:30 open"
check "changed setting takes effect" "$WA" "R1 now :30 -> tap 6:50 closes 19:30"
check "public API shows each restaurant's offset" "$(curl -s $B/api/restaurants | j 'o.restaurants.map(r=>r.id+":"+r.window_offset).join()')" "restaurant-1:0,restaurant-2:30"
EVID=$(curl -s $AUTH $B/api/admin/events | j 'o.active_event_id')
check "restaurant owner can't change window times (403, unchanged)" "$(curl -s -o /dev/null -w '%{http_code}' -X PUT $JSON -H "X-Restaurant-Token: $TOKEN" -d '{"window_offset":30}' $B/api/restaurant/restaurant-1/profile),$(curl -s $B/api/restaurants | j 'o.restaurants[0].window_offset')" "403,0"
check "admin sets it per restaurant (bad value refused, slots list shows it)" "$(curl -s -X PUT $AUTH $JSON -d '{"window_offset":30}' $B/api/admin/events/$EVID/slots/restaurant-1/window-offset | j 'o.window_offset'),$(curl -s -o /dev/null -w '%{http_code}' -X PUT $AUTH $JSON -d '{"window_offset":75}' $B/api/admin/events/$EVID/slots/restaurant-1/window-offset),$(curl -s $AUTH $B/api/admin/events/$EVID/slots | j 'o.map(x=>x.window_offset).join("/")'),$(curl -s -X PUT $AUTH $JSON -d '{"window_offset":0}' $B/api/admin/events/$EVID/slots/restaurant-1/window-offset | j 'o.window_offset')" "30,400,30/30/0/30,0"
check "window setting only on the Admin screen, not the vendor portal" "$(grep -cE 'woff|window_offset|Order windows' public/restaurant.html),$(grep -c "Windows close at" public/admin.html)" "0,1"
check "print receipts helper and 80mm thermal layout" "$(grep -c 'function printReceipts' public/js/common.js),$(grep -c 'size: 80mm' public/css/style.css),$(grep -c 'Cash on delivery' public/js/common.js)" "1,1,2"
check "driver, kitchen and admin have Print receipts buttons" "$(grep -c 'data-print-batch' public/driver.html),$(grep -c 'data-print-slot' public/restaurant.html),$(grep -c 'data-print-slot' public/admin.html),$(grep -c 'Print receipts for this pickup' public/driver.html),$(grep -c 'data-print-order' public/driver.html),$(grep -c 'data-print-order' public/restaurant.html),$(grep -c 'data-print-order' public/admin.html)" "2,1,1,1,1,1,1"
check "receipts never include the delivery code" "$(grep -c delivery_code public/js/common.js),$(grep -c '4-digit delivery code' public/js/common.js)" "0,1"
check "admin restaurant cards have a sticky Save, 30-minute preset, and in-page menu builder" "$(grep -c 'data-save=' public/admin.html),$(grep -c 'Every 30 minutes' public/admin.html),$(grep -c 'One pickup at close' public/admin.html),$(grep -c 'id="item-sheet"' public/admin.html),$(grep -c 'Fill missing photos' public/admin.html)" "1,2,2,1,1"

# t158: typing a restaurant name in admin must persist, and the menu can be built in the same window.
NB=$(curl -s $AUTH -X POST $B/api/admin/events/$EVID/slots)
NBID=$(echo "$NB" | j 'o.id')
check "admin name-save: an empty name is refused with a clear error" "$(curl -s $AUTH $JSON -X PUT -d '{"name":"   "}' $B/api/admin/events/$EVID/slots/$NBID | j 'o.error')" "Type the restaurant name."
PUTN=$(curl -s $AUTH $JSON -X PUT -d '{"name":"Downtown Burgers"}' $B/api/admin/events/$EVID/slots/$NBID)
check "admin name-save: the name persists after save (regression)" "$(echo "$PUTN" | j 'o.name'),$(curl -s $AUTH $B/api/admin/events/$EVID/slots | j "const s=o.find(x=>x.id==='$NBID'); s&&s.name")" "Downtown Burgers,Downtown Burgers"
PUTM=$(curl -s $AUTH $JSON -X PUT -d '{"name":"Downtown Burgers","menu":[{"id":"smash","name":"Smash burger","price":8.5,"description":"Crispy edges","category":"Burgers","available":true},{"id":"fries","name":"Fries","price":3,"description":"","category":"Sides","available":true}]}' $B/api/admin/events/$EVID/slots/$NBID)
check "admin menu builder: add items with name, price, description and category" "$(echo "$PUTM" | j 'o.menu.map(m=>m.name+":"+m.price+":"+(m.description||"")+":"+m.category).join("|")')" "Smash burger:8.5:Crispy edges:Burgers|Fries:3::Sides"
PUTR=$(curl -s $AUTH $JSON -X PUT -d '{"menu":[{"id":"fries","name":"Fries","price":3,"category":"Sides","available":true},{"id":"smash","name":"Smash burger","price":8.5,"description":"Crispy edges","category":"Burgers","available":false}]}' $B/api/admin/events/$EVID/slots/$NBID)
check "admin menu builder: reorder items and mark one sold out" "$(echo "$PUTR" | j 'o.menu.map(m=>m.id+":"+m.available).join("|")'),$(curl -s $AUTH $B/api/admin/events/$EVID/slots | j "const s=o.find(x=>x.id==='$NBID'); s.menu.map(m=>m.id+':'+m.available).join('|')")" "fries:true|smash:false,fries:true|smash:false"
PUT0=$(curl -s $AUTH $JSON -X PUT -d '{"name":"Downtown Burgers","window_minutes":60,"prep_minutes":30}' $B/api/admin/events/$EVID/slots/$NBID)
check "admin can save the close+30 pickup preset with the name" "$(echo "$PUT0" | j 'o.name+","+o.window_minutes+","+o.prep_minutes')" "Downtown Burgers,60,30"
NEW=$(curl -s $AUTH -X POST $B/api/admin/events/$EVID/slots)
NRID=$(echo "$NEW" | j 'o.id')
NTOK=$(echo "$NEW" | j 'o.login_url.split("token=")[1]')
curl -s $AUTH $JSON -X PUT -d '{"name":"Half Hour Cafe","window_minutes":30,"prep_minutes":0,"hourly_cap":12,"hours":{"opens":"06:00","closes":"23:00"}}' $B/api/admin/events/$EVID/slots/$NRID >/dev/null
curl -s -X PUT -H "X-Restaurant-Token: $NTOK" $JSON -d '{"menu":[{"name":"Soup","price":8}]}' $B/api/restaurant/$NRID/menu >/dev/null
NSLOT=$(curl -s $AUTH $B/api/admin/events/$EVID/slots | j "const s=o.find(x=>x.id==='$NRID'); [s.window_minutes,s.prep_minutes,s.hourly_cap,s.hours.opens,s.hours.closes].join()")
check "admin can set a per-restaurant 30-minute schedule, hours, and cap" "$NSLOT" "30,0,12,06:00,23:00"
NWIN=$(curl -s $AUTH -X POST $B/api/admin/restaurants/$NRID/window/open)
check "rolling 30-minute window: pickup is at close (no +30 delay) and the window is at most 30 minutes" "$(echo "$NWIN" | j '[Math.round((Date.parse(o.pickup_at)-Date.parse(o.closes_at))/60000),Math.round((Date.parse(o.closes_at)-Date.parse(o.opens_at))/60000)<=30,Math.round((Date.parse(o.closes_at)-Date.parse(o.opens_at))/60000)>=0].join()')" "0,true,true"
check "restaurant cannot change its own pickup schedule" "$(curl -s -o /dev/null -w '%{http_code}' -X PUT $JSON -H "X-Restaurant-Token: $NTOK" -d '{"window_minutes":60,"prep_minutes":30}' $B/api/restaurant/$NRID/profile)" "403"
check "admin can change default windows, max tip, zone, and ETA numbers" "$(curl -s $AUTH $JSON -X PUT -d '{"order_window_minutes":30,"prep_minutes":0,"max_tip":50,"zone_check":true,"delivery_zips":"26505","driver_speed_kmh":12,"stop_minutes":4,"owner_cut_percent":0}' $B/api/admin/settings | j '[o.order_window_minutes,o.prep_minutes,o.max_tip_cents,o.zone_check,o.delivery_zips.join(),o.driver_speed_kmh,o.stop_minutes].join()'),$(curl -s $B/api/config | j '[o.order_window_minutes,o.prep_minutes,o.max_tip_cents,o.zone_check].join()')" "30,0,5000,true,26505,12,4,30,0,5000,true"
curl -s $AUTH $JSON -X PUT -d '{"order_window_minutes":60,"prep_minutes":30,"max_tip":100,"zone_check":false,"delivery_zips":"","driver_speed_kmh":15,"stop_minutes":3}' $B/api/admin/settings >/dev/null
echo "== t162: partner vs I-order-in-person, tip splits, paid at counter, driver Order at counter"
check "admin has a partner / in-person toggle at the top of each restaurant" "$(grep -c 'Partner (has portal)' public/admin.html),$(grep -c 'I order in person' public/admin.html),$(grep -c 'type-toggle' public/admin.html)" "2,3,4"
check "driver screen has an Order at counter step with the amount to pay" "$(grep -c 'Order at counter' public/driver.html),$(grep -c 'Pay ' public/driver.html),$(grep -c 'counter-box' public/driver.html),$(grep -c 'pay_at_counter_cents' public/driver.html)" "1,1,1,1"
# Downtown Burgers was added by admin (no portal signup): t178 defaults new restaurants to partner (kitchen screen); admin can switch to in-person.
check "admin-built restaurant without a kitchen signup defaults to partner (t178)" "$(curl -s $AUTH $B/api/admin/events/$EVID/slots | j "o.find(x=>x.id==='$NBID').fulfillment")" "partner"
FLIP=$(curl -s $AUTH $JSON -X PUT -d '{"fulfillment":"partner"}' $B/api/admin/events/$EVID/slots/$NBID)
check "admin can switch a restaurant to partner" "$(echo "$FLIP" | j 'o.fulfillment')" "partner"
FLIP2=$(curl -s $AUTH $JSON -X PUT -d '{"fulfillment":"in_person"}' $B/api/admin/events/$EVID/slots/$NBID)
check "admin can switch it back to in-person" "$(echo "$FLIP2" | j 'o.fulfillment')" "in_person"
check "bad fulfillment value is refused" "$(curl -s $AUTH $JSON -X PUT -d '{"fulfillment":"delivery"}' $B/api/admin/events/$EVID/slots/$NBID | j 'o.error')" "Partner (has portal) or I order in person"
# Fresh in-person vendor so the menu and hours are known.
IPV=$(curl -s $AUTH -X POST $B/api/admin/events/$EVID/slots)
IPVID=$(echo "$IPV" | j 'o.id')
curl -s $AUTH $JSON -X PUT -d '{"name":"Festival Tacos","fulfillment":"in_person","menu":[{"id":"taco","name":"Taco","price":5,"category":"Menu","available":true}]}' $B/api/admin/events/$EVID/slots/$IPVID >/dev/null
# Change only the in-person split; partner quotes on TEST Grill must stay 50/50.
curl -s $AUTH $JSON -X PUT -d '{"tip_in_person_driver_percent":70,"tip_in_person_business_percent":30}' $B/api/admin/settings >/dev/null
check "changing the in-person tip split leaves partner quotes at 50/50" "$(post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"burger","qty":1}],"tip_cents":1000}' | j '[o.fulfillment,o.tip_share_to,o.tip_driver_percent,o.tip_driver_cents,o.tip_restaurant_cents].join()')" "partner,restaurant,50,500,500"
curl -s $AUTH -X POST $B/api/admin/restaurants/$IPVID/window/open >/dev/null
IPQ=$(post /api/quote '{"restaurant_id":"'"$IPVID"'","items":[{"id":"taco","qty":1}],"tip_cents":1000}')
check "in-person quote uses the 70/30 business split and snapshots the type" "$(echo "$IPQ" | j '[o.fulfillment,o.tip_share_to,o.tip_driver_percent,o.tip_driver_cents,o.tip_restaurant_cents,o.subtotal_cents].join()')" "in_person,business,70,700,300,500"
IPORD=$(post /api/orders '{"restaurant_id":"'"$IPVID"'","items":[{"id":"taco","qty":1}],"customer":{"name":"Festival Guest","phone":"5550000099"},"delivery":{"campsite":"A-1"},"location":{"lat":40,"lng":-74.996,"source":"pin"},"tip_cents":1000}')
IPID=$(echo "$IPORD" | j 'o.order_id || (o.order&&o.order.id) || 0')
IPTOK=$(echo "$IPORD" | j 'o.token || (o.order&&o.order.public_token) || ""')
check "in-person order snapshots the split and pay-at-counter amount" "$(curl -s "$B/api/orders/$IPID?token=$IPTOK" | j '[o.fulfillment,o.tip_share_to,o.tip_driver_percent,o.tip_driver_cents,o.tip_restaurant_cents,o.pay_at_counter_cents,o.subtotal_cents].join()')" "in_person,business,70,700,300,500,500"
OWED_IP=$(curl -s $AUTH $B/api/admin/owed)
check "owed view lists in-person food as paid at counter, not owed to the restaurant" "$(echo "$OWED_IP" | j "const r=o.restaurants.find(x=>x.id==='$IPVID'); [r.fulfillment,r.paid_at_counter_cents,r.owed_cents,r.tip_share_cents,r.business_tip_cents,o.total_paid_at_counter_cents>=r.paid_at_counter_cents].join()")" "in_person,500,0,0,300,true"
# Deliveries for a driver should include the counter-pay fields (even before assignment, claimable list).
# Restore in-person tip split so later checks see the defaults.
curl -s $AUTH $JSON -X PUT -d '{"tip_in_person_driver_percent":50,"tip_in_person_business_percent":50}' $B/api/admin/settings >/dev/null
check "public config still shows both tip splits after restore" "$(curl -s $B/api/config | j '[o.tip_driver_percent,o.tip_restaurant_percent,o.tip_in_person_driver_percent,o.tip_in_person_business_percent].join()')" "50,50,50,50"
echo "== Fallback: other-team drivers still get a ready batch when this restaurant has no one on shift"
# The seed check above cleared restaurant-1's menu. Put a burger back through the running server so we can place a test order.
EV2=$(curl -s $A2 $U2/api/admin/events | j 'o.active_event_id')
R1TOK=$(curl -s $A2 $U2/api/admin/events/$EV2/slots | j 'o.find(s=>s.id==="restaurant-1").login_url.split("token=")[1]')
curl -s -X PUT -H "X-Restaurant-Token: $R1TOK" $JSON -d '{"menu":[{"name":"Burger","price":10,"description":"Test burger"}]}' $U2/api/restaurant/restaurant-1/menu >/dev/null
# Ann+Cy (1,3) and Floater (5) off; Bo+Dee (2,4) back on restaurant-2's team.
for id in 1 3 5; do curl -s $A2 $JSON -d '{"available":false}' $U2/api/drivers/$id/availability >/dev/null; done
for id in 2 4; do curl -s $A2 $JSON -d '{"available":true}' $U2/api/drivers/$id/availability >/dev/null; done
curl -s $A2 -X POST $U2/api/admin/restaurants/restaurant-1/window/open >/dev/null
TEAMORD restaurant-1 x 501 "Gillians" "40.012" "-74.991"
FALL_BATCH=$(curl -s $A2 $U2/api/admin/batches | j 'o.find(b=>b.restaurant_id==="restaurant-1"&&b.status==="open").id')
FALL_ID=$(curl -s $A2 $U2/api/admin/orders | j "const r=o.filter(x=>x.customer_name==='T501').slice(-1)[0]; r?r.id:0")
curl -s $A2 -X POST $U2/api/admin/batches/$FALL_BATCH/close >/dev/null
curl -s $A2 -X POST $U2/api/admin/batches/$FALL_BATCH/ready >/dev/null
FALL_ASG=$(curl -s $A2 $U2/api/admin/orders | j "const r=o.find(x=>x.id==$FALL_ID); r&&r.driver_id!=null?String(r.driver_id):''")
check "no restaurant-1 team on shift -> order is still assigned to an available driver (fallback)" "$(echo "$FALL_ASG" | j '["2","4"].includes(String(o))')" "true"
# The assigned other-team driver sees Ready for pickup and the items.
BO=$(curl -s $A2 $U2/api/drivers/${FALL_ASG}/deliveries)
check "that driver sees Ready for pickup and the items" "$(echo "$BO" | j "const d=o.deliveries.find(x=>x.id==$FALL_ID); const p=o.next_pickup||{}; [Boolean(d),Boolean(d&&d.items&&d.items.length),Boolean(p.ready||(d&&(d.ready_for_pickup||d.batch_status==='ready')))].join()")" "true,true,true"
echo "== Less like a phishing page: plain staff note, code labels, footer, About, robots, verification tag"
NOTE='Skip the Line festival food delivery · staff sign-in'
check "staff note on /r, /d, organizer sign-in" "$(for u in r d admin/login; do curl -s http://localhost:$P2/$u | grep -cF "$NOTE"; done | tr '\n' ,)" "1,1,1,"
check "code labels, no credential-style inputs on /r and /d" "$(curl -s http://localhost:$P2/r | grep -c '>Restaurant code<'),$(curl -s http://localhost:$P2/d | grep -c '>Driver code<'),$(curl -s http://localhost:$P2/admin/login | grep -c '>Organizer code<'),$(cat public/r.html public/d.html | grep -ciE 'type="password"|current-password|>Password<')" "1,1,1,0"
check "About footer + title + meta description on every page" "$(printf '[%s]' "$(for f in public/*.html; do case "$f" in public/restaurants.html|public/google*.html) continue;; esac; grep -q 'Skip the Line · festival food delivery · <a href="/about.html">' $f && grep -q 'href="/about.html"' $f && grep -q '<title>' $f && grep -q 'name="description"' $f || echo "$f"; done)")" "[]"
check "about page + robots.txt" "$(curl -s -o /dev/null -w '%{http_code}' http://localhost:$P2/about.html),$(curl -s http://localhost:$P2/robots.txt | grep -cE '^Disallow: /(admin|api|r|d)$')" "200,4"
check "no other brand wording (Square / DoorDash / Google Maps; t186 allows the driver's offline-map tip that names Google Maps)" "$(printf '[%s]' "$(grep -rniE 'square-style|square up|doordash|google maps' public src README.md | grep -v 'offline map in Google Maps' | cut -d: -f1 | sort -u || true)")" "[]"
check "verification tag on the home page when set (pasted whole tag ok)" "$(curl -s http://localhost:$P2/ | grep -c '<meta name="google-site-verification" content="smokeVerify_123" />'),$(curl -s $B/ | grep -c 'google-site-verification')" "1,0"
kill $PID2 2>/dev/null; wait $PID2 2>/dev/null || true; rm -rf "$T2D"; mkdir -p "$T2D/events"
( unset ADMIN_PASSWORD BASE_URL; PORT=$P2 DB_PATH="$T2D/t.db" EVENTS_DIR="$T2D/events" RENDER_EXTERNAL_URL=https://skip-render-test.onrender.com exec node server.js > /dev/null 2>&1 ) & PID2=$!
for i in $(seq 1 50); do curl -s "http://localhost:$P2/api/config" >/dev/null && break; sleep 0.1; done
check "Render's RENDER_EXTERNAL_URL used when BASE_URL unset" "$(curl -s -u admin:change-me http://localhost:$P2/api/admin/settings | j 'o.base_url')" "https://skip-render-test.onrender.com"
kill $PID2 2>/dev/null; wait $PID2 2>/dev/null || true; rm -rf "$T2D"
check "...and open with the password" "$(for p in /admin.html /driver.html /restaurant.html; do curl -s -o /dev/null -w '%{http_code} ' $AUTH $B$p; done)" "200 200 200"
check "no real SMS sent (all dry-run)" "$(curl -s $AUTH $B/api/admin/orders/${ID[A]}/notifications | j "o.every(n=>n.status===\"dry_run\")")" "true"

echo "== t167: Square card payments (Square API mocked), cash stays, booth card, refunds, Money view"
check "Square keys missing on the main test server: card option off, cash only" "$(curl -s $B/api/config | j '[o.cardEnabled,o.card_provider,o.square.enabled,o.payment_mode].join()')" "false,,false,pay_on_delivery"
check "checkout has the Cash / Card choice, Square card form, Google Pay button, hidden unless cardEnabled" "$(grep -c 'id="pay-opts"' public/checkout.html),$(grep -c 'card-container' public/checkout.html | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'googlePay' public/checkout.html | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'cfg.cardEnabled' public/checkout.html),$(grep -c 'Pay your driver on delivery' public/checkout.html)" "1,yes,yes,1,2"
check "admin has the card on/off toggle, Paid-by-card-at-booth, Refund card and How customers paid" "$(grep -c 'id="set-card"' public/admin.html),$(grep -c 'data-booth=' public/admin.html),$(grep -c 'data-refund=' public/admin.html),$(grep -c 'ptitle">How customers paid' public/admin.html)" "1,1,1,1"
check "driver screen has Paid by card at booth (Square)" "$(grep -c 'data-boothpaid' public/driver.html | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'paid-by-card' public/driver.html)" "yes,1"
check "kitchen tickets show Cash / Card payment chips" "$(grep -c 'kds-pay' public/restaurant.html | sed 's/^[1-9][0-9]*$/yes/')" "yes"
check "receipt shows payment method and Square reference (never the delivery code)" "$(grep -c 'receiptPaymentRef' public/js/common.js | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'Card at booth (Square Tap to Pay)' public/js/common.js)" "yes,1"
check "no Square access token in any file served to browsers" "$(grep -rlE 'SQUARE_ACCESS_TOKEN|EAAA' public | wc -l | tr -d ' ')" "0"
echo "== t167: sold-out items, pause ordering, prep list (homepage restored)"
curl -s -X PUT -H "X-Restaurant-Token: $TOKEN" $JSON -d '{"cuisine":"Burgers <b>& Fries</b>"}' $B/api/restaurant/restaurant-1/profile >/dev/null
check "cuisine saves from the restaurant portal (no angle brackets) and shows publicly" "$(curl -s $B/api/restaurants | j 'o.restaurants[0].cuisine')" "Burgers b& Fries/b"
curl -s -X PUT -H "X-Restaurant-Token: $TOKEN" $JSON -d '{"menu":[{"id":"burger","name":"Burger","price":13,"category":"Menu"},{"id":"fries","name":"Fries","price":5,"category":"Menu","available":false}]}' $B/api/restaurant/restaurant-1/menu >/dev/null
check "sold-out item stays on the public menu flagged unavailable (shows 'Sold out')" "$(curl -s $B/api/restaurants/restaurant-1 | j 'o.menu.map(m=>m.id+":"+m.available).join()'),$(grep -c 'sold-pill' public/menu.html | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'Sold out</span>' public/menu.html | sed 's/^[1-9][0-9]*$/yes/')" "burger:true,fries:false,yes,yes"
check "sold-out item can't be added (no data-item / add button, sheet refuses)" "$(grep -c "sheetUnavailable = unavailable" public/menu.html),$(grep -c 'soldout' public/menu.html | sed 's/^[1-9][0-9]*$/yes/')" "1,yes"
check "sold-out item refused at quote and at order" "$(post /api/quote '{"restaurant_id":"restaurant-1","items":[{"id":"fries","qty":1}]}' | grep -c 'sold out'),$(post /api/orders "{$ORDER_BASE,$LOC}" | grep -c 'sold out')" "1,1"
check "restaurant portal: In stock / Sold out toggle on each item" "$(grep -c 'class=\"stockbtn' public/restaurant.html),$(grep -c 'marked sold out' public/restaurant.html)" "1,1"
check "when every item is sold out the card says so (not 'Menu coming soon')" "$(curl -s -X PUT -H "X-Restaurant-Token: $TOKEN" $JSON -d '{"menu":[{"id":"burger","name":"Burger","price":13,"category":"Menu","available":false}]}' $B/api/restaurant/restaurant-1/menu >/dev/null; curl -s $B/api/restaurants | j 'o.restaurants[0].listed+","+o.restaurants[0].all_sold_out')" "false,true"
curl -s -X PUT -H "X-Restaurant-Token: $TOKEN" $JSON -d '{"menu":[{"id":"burger","name":"Burger","price":13,"category":"Menu"},{"id":"fries","name":"Fries","price":5,"category":"Menu"}]}' $B/api/restaurant/restaurant-1/menu >/dev/null
check "pause ordering: public flag, customers see 'Not taking orders right now', orders refused" "$(curl -s -H "X-Restaurant-Token: $TOKEN" $JSON -d '{"paused":true}' $B/api/restaurant/restaurant-1/sales | j 'o.paused'),$(curl -s $B/api/restaurants | j 'o.restaurants[0].paused+"/"+o.restaurants[0].open'),$(post /api/orders "{$ORDER_BASE,$LOC}" | grep -c 'Not taking orders right now'),$(grep -c 'Not taking orders right now' public/menu.html public/index.html | tr '\n' ' ')" "true,true/false,1,public/menu.html:1 public/index.html:1"
check "pause toggle is on the Prep list and on Orders; resume works" "$(grep -c 'data-pause' public/restaurant.html | sed 's/^[1-9][0-9]*$/yes/'),$(grep -c 'pauseRow(' public/restaurant.html | tr -d ' '),$(curl -s -H "X-Restaurant-Token: $TOKEN" $JSON -d '{"paused":false}' $B/api/restaurant/restaurant-1/sales | j 'o.paused'),$(curl -s -H "X-Restaurant-Token: $TOKEN" $B/api/restaurant/restaurant-1/dashboard | j 'o.restaurant.paused')" "yes,3,false,false"
check "prep list: one row per item with total quantity (x8 style), window chips" "$(grep -c 'class=\"prep-qty\">×' public/restaurant.html),$(grep -c 'data-prepslot' public/restaurant.html | sed 's/^[1-9][0-9]*$/yes/'),$(curl -s -H "X-Restaurant-Token: $TOKEN" $B/api/restaurant/restaurant-1/dashboard | j 'o.slots.every(s=>Array.isArray(s.prep_list))')" "1,yes,true"
SQ_OUT=$(node scripts/square-test.js 2>&1 || true)
echo "$SQ_OUT" | grep -E '^(PASS|FAIL|      )' || echo "$SQ_OUT" | tail -20
SQ_P=$(echo "$SQ_OUT" | grep -c '^PASS' || true); SQ_F=$(echo "$SQ_OUT" | grep -c '^FAIL' || true)
pass=$((pass+SQ_P)); fail=$((fail+SQ_F))
[[ $((SQ_P+SQ_F)) -gt 0 ]] || { echo "FAIL  square-test.js did not run"; fail=$((fail+1)); }

echo "== t168: offline driver mode, staff lockout, GPS privacy, multiple events, arrival texts, restaurant payouts"
IMP_OUT=$(node scripts/improvements-test.js 2>&1 || true)
echo "$IMP_OUT" | grep -E '^(PASS|FAIL|      )' || echo "$IMP_OUT" | tail -20
IMP_P=$(echo "$IMP_OUT" | grep -c '^PASS' || true); IMP_F=$(echo "$IMP_OUT" | grep -c '^FAIL' || true)
pass=$((pass+IMP_P)); fail=$((fail+IMP_F))
[[ $((IMP_P+IMP_F)) -gt 0 ]] || { echo "FAIL  improvements-test.js did not run"; fail=$((fail+1)); }

echo "== t177: import menu from photo (AI mocked)"
MI_OUT=$(node scripts/menu-import-test.js 2>&1 || true)
echo "$MI_OUT" | grep -E '^(PASS|FAIL|      )' || echo "$MI_OUT" | tail -20
MI_P=$(echo "$MI_OUT" | grep -c '^PASS' || true); MI_F=$(echo "$MI_OUT" | grep -c '^FAIL' || true)
pass=$((pass+MI_P)); fail=$((fail+MI_F))
[[ $((MI_P+MI_F)) -gt 0 ]] || { echo "FAIL  menu-import-test.js did not run"; fail=$((fail+1)); }

echo "== t179: Add to home screen button on the customer homepage"
check "homepage has the install card (t181b: above the restaurants) and the iPhone steps sheet" "$(grep -c 'id="install-card"' public/index.html),$(grep -c 'Add SKIP THE LINE to your home screen' public/index.html),$(grep -c 'id="install-sheet"' public/index.html),$(awk '/id="list"/{l=NR} /id="install-card"/{c=NR} END{print (c>l)?"after-list":"before-list"}' public/index.html)" "1,2,1,before-list"
check "iPhone sheet shows Share, Add to Home Screen, Add" "$(grep -c 'Tap <b>Share</b>' public/index.html),$(grep -c '<b>Add to Home Screen</b>' public/index.html),$(grep -c 'Tap <b>Add</b>' public/index.html)" "1,1,1"
check "install prompt is caught early, appinstalled + standalone + 14-day dismiss are handled" "$(grep -c "addEventListener('beforeinstallprompt'" public/index.html),$(grep -c "addEventListener('appinstalled'" public/index.html),$(grep -c 'display-mode: standalone' public/index.html),$(grep -c '14 \* 24 \* 60 \* 60 \* 1000' public/index.html),$(grep -c .stl-install-hidden-until. public/index.html)" "1,1,1,1,2"

echo "== t180: Get the app card shows on Android without Chrome's install prompt"
check "t180 card rule replaced in t181 (no UA/mobile detection)" "$(grep -c 'card.hidden = installed || standalone() || snoozed() || !(mobile || canPrompt);' public/index.html)" "0"
check "Android fallback sheet: Chrome menu steps + Samsung Internet line + Install now when the prompt arrives" "$(grep -c 'id="install-steps-android"' public/index.html),$(grep -c 'at the top right of Chrome' public/index.html),$(grep -c '<b>Install app</b> or <b>Add to Home screen</b>' public/index.html),$(grep -c 'id="install-samsung"' public/index.html),$(grep -c 'Samsung Internet:' public/index.html),$(grep -c 'id="install-sheet-now"' public/index.html)" "1,1,1,1,1,1"
check "service worker update reloads a page controlled by an older worker (no stale homepage)" "$(grep -c "addEventListener('controllerchange'" public/js/common.js),$(grep -c 'const hadController = Boolean(navigator.serviceWorker.controller)' public/js/common.js),$(grep -c "updateViaCache: 'none'" public/js/common.js),$(grep -c "skipWaiting" public/sw.js)" "1,1,1,2"

echo "== t181: Get the app card on every browser + bottom staff logins"
check "card no longer depends on mobile/UA detection (shows unless installed app or closed)" "$(grep -c 'card.hidden = installed || standalone() || snoozed();' public/index.html),$(grep -c 'const mobile =' public/index.html)" "1,0"
check "homepage bottom has Restaurant login (/r), Driver login (/d), Admin (/admin/login) and a permanent Get the app link" "$(grep -c 'For restaurants:</span> <b>Restaurant login</b>' public/index.html),$(grep -c 'href="/r"' public/index.html),$(grep -c 'For drivers:</span> <b>Driver login</b>' public/index.html),$(grep -c 'href="/d"' public/index.html),$(grep -c 'href="/admin/login"' public/index.html),$(grep -c 'id="get-app-link"' public/index.html)" "1,1,1,1,1,1"
check "staff login pages exist" "$(curl -s -o /dev/null -w '%{http_code}' $B/r),$(curl -s -o /dev/null -w '%{http_code}' $B/d),$(curl -s -o /dev/null -w '%{http_code}' $B/admin/login)" "200,200,200"

echo "== t181b: snooze reset, card above the restaurants, quieter login box, light contrast, admin message, favicon"
check "snooze key renamed to -v2 and the old t179/t180 key is removed on load" "$(grep -c "const KEY = 'stl-install-hidden-until-v2';" public/index.html),$(grep -c "removeItem('stl-install-hidden-until')" public/index.html)" "1,1"
check "declining Chrome's install prompt no longer snoozes the card; only the X does" "$(grep -c 'const snooze = ' public/index.html),$(grep -c 'snooze();' public/index.html)" "1,1"
check "Get the app card sits right under Who's cooking and above the restaurant list" "$(awk '/id="sec-title"/{a=NR} /<aside class="install-card"/{b=NR} /<div class="stores" id="list"/{c=NR} END{print (a<b && b<c) ? "yes" : "no"}' public/index.html)" "yes"
check "bottom login box: grey arrows, plain-text Get the app link, small gap above" "$(grep -cF 'body.cust .staff-logins a::after { color: var(--muted); }' public/css/premium.css),$(grep -c 'body.cust.shop main.wrap { padding-bottom: 20px; }' public/css/premium.css),$(awk '/t181b: install card under/{f=1} f && /body.cust .get-app-link \{/{g=NR} g && NR>g && NR<=g+2 && /border: 0/{print "noborder"; exit}' public/css/premium.css)" "1,1,noborder"
check "light theme: restaurant names, lead line and Who's cooking use dark text" "$(grep -c 'html\[data-theme="light"\] body.cust h2.sec,' public/css/premium.css),$(grep -c 'html\[data-theme="light"\] body.cust .where h2 { color: var(--ink); }' public/css/premium.css)" "1,1"
check "admin wrong-password message is just Wrong password (no Render setting)" "$(grep -c "error: 'Wrong password.'" src/auth.js),$(grep -rc 'ADMIN_PASSWORD set in Render' src public | awk -F: '{s+=$2} END{print s+0}')" "1,0"
check "favicon.ico is served and linked from the pages" "$(curl -s -o /dev/null -w '%{http_code}' $B/favicon.ico),$(curl -s -o /dev/null -w '%{content_type}' $B/favicon.ico | grep -c 'image/'),$(grep -l 'href="/favicon.ico"' public/*.html | wc -l | tr -d ' ')" "200,1,13"
check "assets and cache are t186 (phones refresh), build label t186" "$(grep -c "const CACHE = 'stl-t186';" public/sw.js),$(grep -c "APP_BUILD = 't186';" public/sw.js public/js/common.js | awk -F: '{s+=$2} END{print s}'),$(grep -l '?v=t186"' public/*.html | wc -l | tr -d ' '),$(grep -ohE '?v=t18[0-5][a-c]?"' public/*.html | wc -l | tr -d ' ')" "1,2,13,0"

echo "----"; echo "$pass passed, $fail failed"
[[ $fail -eq 0 ]]
