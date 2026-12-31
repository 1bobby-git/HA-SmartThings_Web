## 1.8.97 실시간 이벤트가 끊겼을 때 자동 재연결

- 전체 확인에서 찾은 변경이 실시간으로는 오지 않았으면 Bridge가 실시간 연결을 다시 맺습니다. 재연결하는 동안 Bridge 상태가 잠깐 `재연결 중`으로 바뀝니다.
- 로그의 `realtime_events_missed`에서 `attempt`는 연속 시도 횟수, `missedChanges`는 실시간으로 받지 못한 변경 수, `quietMs`는 이벤트가 없던 시간입니다. 이 줄이 자주 나오면 로그와 함께 알려 주세요.

## 1.8.96 기기 상세 자동 확인과 느린 컴퓨터

- 처음 설치한 뒤, 새 기기를 추가한 뒤, 그리고 정보가 덜 채워진 기기는 일주일에 한 번, Bridge가 기기마다 SmartThings 웹 상세 화면을 새 탭으로 열어 버튼과 선택 항목을 찾습니다. Raspberry Pi 4처럼 느린 컴퓨터에서는 이 동안 CPU 사용률이 높아집니다.
- 이제 방문에 걸린 시간의 4배(최대 5분)를 쉬고 다음 기기로 넘어갑니다. 대신 전체 확인이 끝나기까지 더 오래 걸립니다.
- 로그의 `detail_discovery_visit`에서 `durationMs`는 방문에 걸린 시간, `restMs`는 그 뒤에 쉬는 시간입니다. 앱이 무겁다고 느껴지면 이 줄과 앱 정보 화면의 CPU·메모리 사용률을 함께 알려 주세요.

## 1.8.95 로그 수준과 저장 간격

- `log_level`: `info`(기본값)는 지금까지와 같은 로그를 남깁니다. `warning`은 정보 로그를 숨기고, `error`는 오류만 남깁니다. `trace`와 `debug`는 `info`와 같습니다. 문제를 신고할 때는 `info`로 두고 앱을 재시작한 뒤의 로그가 필요합니다.
- 상태값만 바뀌면 기기 목록 캐시를 최대 1분에 한 번 저장합니다. 기기, 방, 장면, 연결 상태가 바뀌면 5초 안에 저장하고, 앱을 정상 종료하면 남은 변화를 바로 저장합니다. 이 캐시는 앱이 시작할 때만 읽으며, 첫 동기화에서 실제 상태로 바로잡힙니다.
- `inventory_persist_timing`과 `device_store_persist_failed`는 10분에 한 번만 남고, 그 사이 생략한 횟수가 `suppressed`로 붙습니다.

## 1.8.37 로그인 세션 백업

Bridge와 HA 통합을 1.8.37으로 함께 업데이트하고 Bridge 앱을 재시작하세요. 기존 `/data/chromium-profile`을 우선 사용하며, 인증된 SmartThings 위치 페이지가 없거나 보호된 probe가 재인증을 요구할 때만 bridge-secret으로 암호화한 `/data/session-state.json` 보조 사본을 사용합니다. 복원 후 protected GET이 성공한 경우에만 세션을 계속 사용하고, 실패하면 원래 로그인/MFA 흐름을 유지합니다.

`/data/session-state.json`에는 쿠키·localStorage가 평문으로 기록되지 않으며 파일 권한은 add-on의 비공개 데이터 정책을 따릅니다. 서버 세션 만료나 MFA를 우회하지 않습니다. 사용자 Samsung 계정으로 add-on 재시작과 프로필 손상 복구를 확인하는 운영 검증은 별도입니다.

## 1.8.36 조명 keeper 앱 클라이언트 fast path

Bridge와 HA 통합을 1.8.36으로 함께 업데이트하고 Bridge 앱을 재시작하세요. 조명 계획은 현재 로그인 keeper에 SmartThings 웹앱의 `api/device` 서비스가 이미 로드돼 있으면 그 서비스를 우선 재사용합니다. 새 탭/컨텍스트를 열거나 쿠키를 복제하지 않습니다. 서비스가 아직 없을 때만 기존 Advanced CSRF POST를 사용하며, 한 번 `patch()`를 시도한 요청은 실패 시 다른 전송으로 자동 재전송하지 않습니다.

`advanced_request_timing`에 `appClient:true`가 보이면 fast path가 사용된 것입니다. 이 경우 `fetchMs`는 웹앱 client patch 대기 시간입니다. `light_command_batch_enabled=true`이면 검증된 전원+밝기/색상/색온도 조합을 계속 한 요청으로 보냅니다. 실제 상태 확인은 유지하므로 HA 요청 완료 시간이 물리 동작보다 늦을 수 있습니다. 요청값을 낙관적으로 상태에 쓰지는 않습니다.

## 1.8.16 재실 및 방/영역 동기화

Bridge 앱과 HA 통합을 함께 업데이트하고 재시작합니다. 방 동기화는 기본 켬이고 명시적으로 저장된 끔 옵션은 보존합니다. 확인된 Advanced room과 같은 location의 방 이름을 우선하며 HA 기기 영역을 따로 관리하려면 통합 옵션에서 동기화를 끄세요. 엔티티별 수동 영역은 변경하지 않습니다. 새 재실 엔티티는 실제 occupancy/peopleCounter 상태만 읽으며 숫자 제어·명령 방식은 유지합니다. [동작 조건 및 검증 한계](../../docs/OCCUPANCY_ROOM_SYNC_1.8.16.md).

## 1.8.14 Advanced 명령 전용 제어

Bridge와 HA 통합을 모두 1.8.14로 업데이트하세요. 실제 카탈로그의 enum 선택·정수 입력·무인수 버튼을 보완하며 기존 엔티티 ID와 로그인 프로필을 유지합니다. 새 명령 전용 제어는 접수만 확인하고 현재값을 추측하지 않습니다. [상세 안내](../../docs/ADVANCED_COMMAND_CONTROLS_1.8.14.md)를 참고하세요.

## Home Monitor 1.8.13

Home Monitor 모드 변경은 로그인된 웹앱의 직접 보안 요청을 사용합니다. 외출↔실내 전환에 중간 해제나 DOM 버튼 탐색을 사용하지 않습니다. 성공 여부는 실제 상태로 확인하며, 응답 불명확 시 재전송하지 않습니다.

# SmartThings Web Bridge

## 이전 버전 1.8.11의 동작 (현재 버전에는 적용되지 않음)

실제 보안 카드의 버튼을 사용합니다. 경비 모드 간 전환은 **해제 → 해제 상태 확인 → 요청 모드 → 최종 확인** 순서입니다. 중간에 경비가 해제되며 재경비가 실패하면 해제 상태에 남을 수 있습니다. `command_transition_disarm_failed` / `command_transition_rearm_failed`가 나오면 실제 상태를 확인하세요. 문구·로고를 누르는 방식은 이 카드에서 사용하지 않습니다. Bridge와 HA 통합을 함께 업데이트하세요.


Home Assistant OS/Supervised users install this as a normal add-on. Supervisor manages the underlying container; no separate Docker installation or Docker commands are required on the Home Assistant host.

For the current private repository, build the local add-on package first:

```powershell
npm ci
npm run package:addon
```

Copy the contents of `dist-addon/smartthings_web_bridge` to `/addons/smartthings_web_bridge`, then open **Settings → Apps → Install app**, choose **Check for updates**, and install **SmartThings Web Bridge** from **Local apps**. The configured slug is `smartthings_web_bridge`; Supervisor prefixes local apps, so the installed runtime slug is `local_smartthings_web_bridge`.

Do not copy the raw `addon/smartthings_web_bridge` source folder to Home Assistant. It lacks generated monorepo build inputs that are included by `npm run package:addon`.

Generated text is canonical UTF-8/LF. Equivalent Windows and Linux checkouts therefore produce the same package-manifest SHA-256 without rewriting monorepo source files.

Keep backup copies outside `/addons`. Supervisor scans child folders there as local apps, so a backup containing the same slug can make an older version appear current.

Version 0.1.177 quarantines recoverable malformed Bridge files under root-only `/data/recovery` instead of blocking port 8098. It never quarantines the dedicated Chromium profile merely because nested ownership migration is pending, and it preserves valid Samsung login stores. If `bridge-secret` was empty or invalid and had to be regenerated, reauthenticate the existing Home Assistant integration once because its previous bearer token can no longer match.

For a passive soak from inside the production-pruned add-on container, use the compiled local collector:

```sh
node dist/tools/haos-soak.js --local-bridge
```

The equivalent package script is `npm run soak:haos:addon`.

Open the add-on Ingress panel, use the noVNC browser view, and sign in to Samsung manually. The bridge keeps `https://my.smartthings.com/location` open and stores that login primarily in its dedicated `/data/chromium-profile` and keeps an encrypted recovery copy under `/data/session-state.json`. Never copy cookies, CSRF values, user IDs, or other browser session material into the integration.

On Supervisor installations, the app publishes its exact runtime hostname and Core-only port `8100` through app discovery after the Bridge health endpoint is ready. The integration uses that value to prefill the Bridge URL. Manual setup remains available, and current repository, local-install, and legacy repository hostnames are tried only as private migration fallbacks.

After the Bridge reaches `CONNECTED`, generate a ten-minute pairing code on its status page and add the `SmartThings Web` integration. Select the SmartThings location to add. As of 0.1.79, the limited alpha exposes all normalized pushed attributes plus binary sensors, switches, lights, buttons, numeric controls, fans, media players, updates, events, covers, climate entities, scenes, SmartThings Home Monitor, and refreshed camera stills. SmartThings Web-only state that the official integration does not model is kept as diagnostic sensors instead of being deleted. Clear domain values are grouped under their primary Home Assistant entities, while raw SmartThings Web content remains available as attributes. It never changes Home Assistant state optimistically. Existing stateful controls retain verified confirmation; command-only catalog controls explicitly return an accepted receipt without claiming a physical state change. Refresh controls require an observed Web button or an exact safe Advanced refresh descriptor; guessed refresh controls are not created.

Live Home Assistant OS 18.2 validation on 2026-08-24 confirmed that the Supervisor-loaded AppArmor profile is enforced and the add-on remains non-privileged with bridge networking. Version 0.1.177 still attempts sandboxed Chromium 151 first as the non-root browser user, but performs one narrowly classified compatibility retry without the Chromium sandbox when the host runtime blocks both the pinned SUID helper and user namespaces. The packaged runtime smoke test requires the status endpoint, Chromium process, and mapped X11 window before passing.

After manual VNC login, the add-on reached `CONNECTED`, observed 213 devices, initially permitted readiness, decoded live DEVICE_EVENT counters, and kept `protocolChangeCount=0` and `restartCount=0`. Version 0.1.23 fixes the old 120-second readiness drop by treating the initial snapshot as a current browser-context proof; heartbeat freshness, recent push traffic, and current-context parser proof still gate readiness.

Version 0.1.28 was then verified on the same HAOS install: the persisted login session restored after add-on updates and Bridge-only restart, the complete inventory was reacquired after a local sequence reset, and readiness stayed true beyond the former 120-second boundary. A targeted manual contact-open action produced one passing component-less candidate and updated Home Assistant about 134 ms after its Bridge source time. Host-reboot recovery and long-idle durability remain unverified.

Home Assistant service usage for `smartthings_web.list_commands`, `smartthings_web.execute_command`, `smartthings_web.speak`, `smartthings_web.reload_inventory`, `smartthings_web.refresh_device`, and `smartthings_web.reconnect_realtime` is documented at `https://github.com/1bobby-git/HA-SmartThings_Web/blob/main/docs/smartthings-web-services-ui-guide.md`. Use Home Assistant Developer Tools -> Actions, select a SmartThings Web device, and copy the exact `commands[].component`, `commands[].capability`, and `commands[].command` values from `list_commands` before executing Advanced-only commands.

The current evidence gate is `DECISION: LIMITED`. Before Phase 2, collect sanitized evidence for long-idle delivery, keep-login behavior across a host reboot, network outage recovery, commands, and complete API independence. Keep Phase 2 closed until the gate reaches GO.

## 1.8.7 브리지 최적화

keeper 동시 복구와 실패 탭 정리, 최대 2,048개 HMAC 별칭 캐시, 캡처 SQL 문 재사용 및 capability 캐시 경합 수정이 포함됩니다. 기존 쿠키/Chromium 프로필·로그인/SSO 복구 간격·명령 동작은 그대로입니다. 서버 측 세션 만료를 연장하거나 우회하지 않습니다.

HA 앱 스토어 새로고침 후 1.8.7로 업데이트하고 앱의 실행 상태를 확인하세요. 기존 HACS 통합 1.8.7 재설치는 필요하지 않습니다. 업데이트 전 앱 백업과 디스크 여유 공간을 확보하고 앱 데이터/프로필은 삭제하지 마세요. 문제가 생기면 업데이트 전 앱 백업을 복원하세요.

브리지 소스 태그는 `bridge-v1.8.7`이며 `v1.8.7` 릴리스의 새 `smartthings-web-bridge-1.8.7.tgz`와 전용 체크섬/provenance를 사용합니다. 자동 회귀 검증과 운영 계정의 장시간 세션·실기기 검증은 별개입니다.


## 1.8.9

- Home Monitor가 캐시된 모드와 같다는 이유만으로 명령을 생략하지 않습니다. 해당 위치의 새 상태 조회로 확인된 경우에만 이미 적용된 상태로 처리합니다.
- Push 누락 시 명령 대기 중에만 최대 5회의 순차적 상태 확인 사이클을 수행합니다. 날짜 없는 반대 상태의 확인은 사이클당 두 번의 읽기를 사용합니다. 정상 이벤트 수신 시 즉시 중단하고, 동시 조회·무제한 재시도·제어 명령 재전송은 하지 않습니다. 확인 제한을 15초로 설정한 예에서는 조회 시작 목표가 1·2·4·7·10초입니다. 변경하지 않은 기본 설정은 30초이며 이 경우 마지막 확인 목표는 25초입니다. 실제 조회시간에 따라 시작이 늦어질 수 있습니다.
- 날짜 없는 반대 상태는 같은 위치에서 새로 수행한 두 번의 조회가 일치하고 조회 도중 더 최신 상태가 들어오지 않은 경우에만 반영합니다. 서버 시각을 만들어 넣지 않고, 일반 스냅샷의 오래된 상태·다른 위치·중간 상태 차단을 유지합니다.
- 명령 완료 후 HA가 실제 Bridge 인벤토리를 한 번 즉시 읽어 SSE 갱신을 기다리던 구간을 보완합니다. 요청 모드를 낙관적으로 표시하지 않으며, 늦게 도착한 이전 시퀀스는 거부합니다.
- 기존 Home Monitor 직접 버튼·선택기·탭 유지, Scene·Advanced commands·speak, 방 연결·개별 스위치·로그인 프로필·엔티티 ID는 보존합니다. protocol 5를 유지합니다.
- 새 회귀 검사에는 누락 Push, 캐시 기반 잘못된 no-op, 다른 위치의 증거, 진행 중 조회 경합, 취소·상한, HA의 완료 후 상태 반영이 포함됩니다. 합성 검사와 실제 Samsung 계정의 성공률·서버 지연은 별개입니다.

## 1.8.10

- Home Monitor 카드에서 검증한 선택기와 aria-controls/aria-owns/aria-labelledby로 직접 연결된 팝업을 같은 요청 안에서 추적합니다. 제목 없이 현재 모드를 제외한 두 선택지만 표시하는 dialog/listbox/menu도 이 연결이 확인된 경우에만 처리합니다. 연결되지 않은 팝업, 중복 대상, 비활성 제어는 계속 차단합니다.
- Home, Arm home, Armed (Home), 집 표기를 해당 Home Monitor 카드와 검증된 팝업 내부에서만 Stay로 해석합니다. 페이지 전체의 Home 메뉴나 방 이름을 누르는 규칙은 추가하지 않습니다. 실내 전환을 위해 자동으로 먼저 해제하지 않습니다.
- 기본 30초 확인 창의 7초~25초 조회 공백을 보완합니다. 상태 재확인이 활성화된 기본 경로의 조회 시작 목표는 1/2/4/7/10/15/20/25초이며 최대 8개 순차 사이클입니다. 실제 읽기 시간이 길면 늦어질 수 있고 정상 이벤트 수신 즉시 중단합니다. 제어 재전송이나 유휴 폴링은 추가하지 않습니다.
- HA가 완료 응답 이상의 시퀀스와 일치하는 실제 보안 상태를 이미 받았다면 중복 전체 인벤토리 조회를 생략합니다. 아직 뒤처졌다면 기존 1회 조회를 유지합니다. 요청값을 낙관적으로 표시하지 않습니다.
- 기존 외출/해제 직접 클릭, 확인까지 탭 유지, Scene/Advanced commands/speak, 로그인 프로필, 영역 및 개별 스위치, 엔티티 ID는 보존합니다. wire protocol은 5입니다.
- 사용자 오류 로그를 먼저 검토했으나 해당 계정의 최신 Web DOM과 단계별 시간은 확보하지 못했습니다. 선택기 패턴과 기본 조회 공백은 소스/합성 회귀로 검증하며 모든 실계정 모드 성공이나 실제 응답 시간 개선을 보장하지 않습니다.

## 조명 묶음 전송 (1.8.32, 선택 사항)

`light_command_batch_enabled` 기본값은 `false`입니다. 기존 조명 전송 방식을 유지합니다. 여러 명령의 순차 접수 대기를 줄여 시험하려면 앱 구성에서 이 값을 `true`로 변경하고 Bridge 앱을 재시작하세요. 다른 설정은 유지하세요.

```yaml
light_command_batch_enabled: true
```

같은 전구/컴포넌트의 검증된 전원·밝기·색상 명령을 한 POST로 보내며 실제 상태 확인은 생략하지 않습니다. 기기의 원자적/순차 실행을 보장하지 않으며 부분 실패를 자동 재전송하지 않습니다. 해당 전구에서 실패하거나 일부 값이 적용되지 않으면 `false`로 되돌리고 앱을 재시작하세요. 단독 켜기/끄기의 서버 왕복 시간은 없어지지 않습니다.

## 허브 정보와 Ping·재부팅 (1.8.88)

SmartThings 허브에 `허브 펌웨어` 진단 센서와 `허브 Ping`·`허브 재부팅` 버튼이 생깁니다. 정보는 브릿지가 이미 읽는 Advanced 기기 목록에서 가져오므로 요청이 늘지 않습니다. Ping과 재부팅은 Advanced 웹의 허브 화면과 같은 주소(`hubdevices/{허브}/util/ping`, `util/reboot`)로 한 번만 보냅니다. 재부팅 버튼은 기본으로 꺼져 있습니다. 일련번호, MAC·IP 주소, Wi-Fi 이름, 노드 ID는 가져오지 않습니다.

## 위치 모드와 자동화 규칙 (1.8.87)

`location_automation_enabled: true` (기본값)이면 브릿지가 설정한 위치의 모드(귀가·외출·취침 등)와 SmartThings 자동화 규칙을 SmartThings Advanced 웹 주소에서 읽습니다.

- Home Assistant에 `위치 모드` 선택 엔티티가 생깁니다. 모드를 바꾸면 브릿지가 모드를 다시 읽어 실제로 바뀐 것을 확인합니다. 모드를 바꿀 권한이 없는 계정에는 만들지 않습니다.
- 규칙마다 켜기·끄기 스위치와 실행 버튼이 생기며 기본으로 꺼져 있습니다. 실행은 한 번만 보내고 결과를 읽을 수 없어 "접수됨"으로 처리합니다.
- 현재 모드는 1분, 모드 목록은 6시간, 규칙은 15분 간격으로 하나씩 읽습니다. 규칙의 동작 내용과 소유자 정보는 저장하거나 로그에 남기지 않습니다.
- 비공식 경로라 삼성이 바꾸면 동작하지 않을 수 있습니다. 끄려면 `false`로 저장하고 앱을 재시작하세요.

## SmartTag 위치 (1.8.86)

`find_geolocation_enabled: true` (기본값)이면 브릿지가 SmartTag처럼 `geolocation` 기능이 있는 기기의 마지막 위치를 SmartThings Advanced 웹이 쓰는 Find 위치 주소(`clientv1/chaser/geolocations`)에서 읽습니다. 따로 로그인하지 않고 브릿지의 기존 SmartThings 세션을 씁니다. 위치는 Home Assistant의 위치 추적(device_tracker) 엔티티로 보입니다.

- `find_geolocation_interval` (120~3600초, 기본 300초): 기기 하나의 위치를 다시 읽는 간격입니다. 브릿지는 10초마다 기기 하나씩만 읽고, 최대 50개 기기까지 읽습니다.
- 이 주소는 공개 API가 아닌 비공식 경로라 삼성이 바꾸면 언제든 동작하지 않을 수 있습니다. 실패해도 다른 동기화에는 영향이 없고, 계속 실패하면 몇 시간 동안 쉬었다가 다시 시도합니다.
- 위치를 새로 요청하지 않고 마지막으로 알려진 위치만 읽습니다. 오래된 위치는 `valid: false`와 `last_update_time`으로 구분할 수 있습니다.
- 좌표는 로그에 남기지 않습니다. 끄려면 `false`로 저장하고 앱을 재시작하세요.

## SmartThings 로그인 유지 자동 적용 (1.8.49)

`keep_signed_in_enabled: true` (기본값)는 브릿지의 **전용 Chromium**에서만 SmartThings 웹 설정의 `로그인 유지`를 켭니다. 휴대폰 브라우저의 설정을 가져오거나 삼성 계정의 보안 정책을 변경하는 기능이 아닙니다. 공유 PC의 로그인 설정에는 적용하지 않습니다.

처음 로그인하거나 Bridge 앱을 재시작하면 먼저 실제 인증을 검사하고 별도 후보 탭에서 설정을 확인합니다. 후보를 새로 열어 설정 저장 여부와 인증을 확인한 다음 운영 탭으로 전환합니다. 이미 켜져 있으면 다시 토글하지 않으며 꺼진 경우에만 한 번 켭니다. 지원 데이터 접근(`Account data access`), `세션 길이` 선택, `로그아웃`, 인증 입력은 조작하지 않습니다.

브릿지 카드에서 `로그인 유지 켜짐 확인`과 현재 `브라우저 세션`을 각각 확인하세요. 카드 내용은 `상태 다시 확인`으로 다시 읽을 수 있습니다. `설정 확인 필요`라면 noVNC의 실제 SmartThings 설정에서 직접 확인하세요. 새 웹 UI를 판독하지 못하면 추측해 클릭하지 않습니다.

자동 적용을 중단하려면 앱 구성에서 `keep_signed_in_enabled`를 `false`로 저장하고 재시작하세요. 이 옵션은 자동 적용만 끕니다. 이미 저장된 웹의 로그인 유지 설정은 자동으로 끄지 않으므로 필요하면 웹 설정에서 직접 끄세요. 브라우저 실행 중 로그인 유지 시간을 늘리는 설정이므로 전용 브릿지와 Home Assistant 관리 접근은 신뢰할 수 있는 사용자로 제한하세요.

실제 계정에서 8시간·24시간 이후에도 유지되는지는 별도 실사용 검증 대상입니다. 설정이 켜져 있어도 서버가 재인증을 요구할 수 있으며, 브릿지 재시작 후 실제 인증 확인을 생략하지 않습니다.


### 로그인 유지를 켰는데 브릿지가 확인하지 못할 때

브릿지 내부 브라우저(noVNC)의 SmartThings 기기 화면에서 **App settings(앱 설정) 메뉴 → 설정 → 로그인 유지**를 확인하세요. 휴대폰이나 별도 데스크톱 브라우저 화면만으로는 브릿지 프로필의 설정을 확인할 수 없습니다.

이미 켜져 있다면 다시 끄거나 켜지 마세요. **설정 창을 열린 상태로 둔 뒤 브릿지 상태 페이지의 ‘상태 다시 확인’**을 누르면 현재 스위치 값을 읽기 전용으로 확인합니다. 브릿지는 `aria-checked`와 연결된 읽기 전용 입력의 실제 `checked` 값을 비교하며, 다른 Support 접근 스위치나 로그아웃 버튼을 누르지 않습니다.

‘현재 열린 설정에서 켜짐 확인’과 ‘페이지를 다시 열어 유지 확인’은 서로 다른 확인 결과입니다. 메뉴를 자동으로 찾지 못했다는 안내는 로그인 유지가 꺼졌거나 로그인 세션이 만료되었다는 뜻이 아닙니다. 설정 창이 닫혀 있을 때 다시 확인을 요청하면 기존의 인증·명령 실행 보호 절차 안에서 별도 브라우저 탭으로 검사하며, 진행 중인 명령이나 인증 절차가 있으면 기다립니다.


## 실제 로그인 세션 확인 (1.8.53)

## 로그인 유지: 실제 세션 검증과 같은 탭 갱신

- 설정 화면의 `stayLoggedIn`과 서버 응답이 반영된 실제 세션의 `stayLoggedIn`·만료 시간을 구분합니다. 새로운 **실제 로그인 세션** 카드에서 설정값, 실제 적용, 현재 남은 유효 시간을 확인할 수 있습니다.
- 로그인된 SmartThings 웹이 자연스럽게 생성한 클라이언트와 실제 액션을 재사용합니다. 정상 세션에서는 기존 탭을 유지하며, 설정 불일치나 만료 임박 시에만 보충 갱신을 요청합니다. 기존 웹 갱신이 진행 중이면 중복 요청하지 않습니다.
- 재인증 함수의 반환만으로 성공 처리하지 않습니다. 새로운 실제 세션 결과와 같은 페이지의 보호된 Location 읽기로 검증하며, **설정 적용**과 **만료 연장**을 구분합니다. 늦은 페이지·사용자 변경 결과는 폐기합니다.
- 보충 갱신은 진행 중인 기기 명령·확인 작업이 끝난 뒤 시작합니다. 기존 정상 탭은 먼저 닫지 않으며, 지원하지 않는 웹 구조·갱신 미확인 상황에는 기존의 검증된 브라우저 복구 경로를 유지합니다.
- `App settings → 설정`, `SmartThings for Web` 표기, 읽기 전용 `stayLoggedIn` 입력과 실제 `toggle-switch-stayLoggedIn` 버튼 구조를 인식합니다. 이미 켜진 스위치는 다시 누르지 않고, 설정창이 열려 있으면 읽기 전용으로 감지합니다. **상태 다시 확인**은 실제 브라우저 재검사를 요청합니다.
- 기능성 설정 저장 동의를 임의로 바꾸지 않습니다. 쿠키·인증 정보·계정 식별자는 새 진단에 포함하지 않으며, 별도 로그인 클라이언트를 만들지 않습니다. 기존 기기/엔티티 ID, 페어링, noVNC, 한글 UI와 쉐도우 없는 작은 radius 디자인을 유지합니다.

### 업데이트 및 확인

Bridge 앱을 1.8.53으로 업데이트하세요. 브릿지 내부 브라우저(noVNC)의 SmartThings 설정에서 **로그인 유지**를 켜 둡니다. 휴대폰·PC의 별도 브라우저 설정만으로 브릿지에도 적용되었다고 판단하지 마세요. 브릿지 화면에서 **실제 세션 유지 확인됨**을 확인합니다. 이미 켜 놓은 설정을 껐다 켜거나 계정을 삭제할 필요는 없습니다.

### 검증 범위

자동 테스트는 분리된 가상 상태와 로컬 응답으로 구성한 실제 Chromium을 사용합니다. 실제 Samsung 계정의 8시간·24시간 연속 유지나 재시작 후 인증 유효성을 보장하는 결과는 아닙니다. 서버가 재인증을 요구하거나 인증 화면이 나타나면 사용자 인증 화면을 보존합니다. 웹 내부 구조가 달라져 신호를 읽지 못하면 확인 불가로 표시하며 성공으로 간주하지 않습니다.
