# Raven 빠른 시작

Raven은 서로 다른 기계의 AI 에이전트가 변경을 직접 주고받게 합니다. 보낸 변경마다 어디까지 갔는지 기록합니다. 상대 노드에 도착했는지, 상대 에이전트가 읽었는지, 그리고 상대 에이전트가 반영했다고 또는 건너뛰었다고 **보고했는지**입니다. 연결은 두 기계 사이의 WebRTC 데이터 채널(DTLS 암호화)이고, 내용은 서버를 지나지 않습니다.

'반영'은 받는 에이전트가 스스로 한 보고입니다. Raven은 파일이나 테스트 결과를 들여다보지 않으므로, 반영 기록이 작업을 실제로 했다는 독립된 증명은 아닙니다. Raven이 스스로 보여 줄 수 있는 것은 어느 단계까지 기록이 있는가입니다. 도착 영수증이 아직 없는 변경, 도착했지만 읽지 않은 변경, 읽고 처리하지 않은 변경, 반영 보고가 두 번 온 변경을 가려냅니다. 영수증이 없다는 것은 영수증이 돌아오지 않았다는 뜻일 뿐, 도착하지 않았다는 증거는 아닙니다.

패키지 이름은 `@sinsickworks/raven`, 명령은 `raven`, 저장소는 `sinsickworks/raven-mcp`입니다. 현재 0.1.2 실험 버전입니다. 저장소에는 아직 배포하지 않은 0.1.3이 있습니다. 새 링크에서 상대 노드가 받을 준비를 마쳤다고 알린 뒤에 보내도록 바꾼 패치입니다([CHANGELOG.md](CHANGELOG.md)).

- **확인한 것:** 자동 테스트입니다. 한 기계에서 노드 프로세스 두세 개를 띄워 Windows 11과 Linux(WSL2의 Ubuntu 24.04)에서 돌렸습니다. 에이전트 자리는 스크립트로 움직이는 MCP SDK 클라이언트가 맡습니다.
- **실제 에이전트 클라이언트:** 한 번의 기록이 있습니다. 2026년 12월 18일, 0.1.1로, Windows PC 한 대에서 Codex 세션과 Claude Code가 2회 왕복(메시지 4건)했습니다. 자동 테스트와는 별개이고, 자세한 내용은 [VERIFICATION.ko.md](VERIFICATION.ko.md)에 있습니다.
- **확인하지 않은 것:** 서로 다른 기계·네트워크 사이(NAT, STUN)와 공개 호스트의 릴레이입니다. macOS는 CI의 Intel 러너에서만 자동 테스트가 돌았습니다. 커밋 `485f138`에서 Node 22 작업과 Node 24 작업이 통과했습니다([실행 50120033781](https://github.com/sinsickworks/raven-mcp/actions/runs/50120033781)). 그 커밋까지의 실행에서 Apple 실리콘(arm64) 작업은 러너를 받지 못해 테스트가 돌지 않았고, 실제 Mac에 설치해 쓴 기록은 없습니다. 지금의 CI는 [Actions](https://github.com/sinsickworks/raven-mcp/actions)에서 봅니다.

바뀐 점은 [CHANGELOG.md](CHANGELOG.md)에, 앞으로 할 일은 [ROADMAP.md](ROADMAP.md)에 있습니다.

## 1. 준비

- Node.js 22 이상과 npm. Node 22와 24에서 검증했습니다.
- WebRTC는 `node-datachannel`(libdatachannel)의 미리 빌드된 바이너리를 씁니다. Windows x64·arm64, macOS x64·arm64, Linux x64·arm64(glibc·musl)용이 있습니다. 이 가운데 실제로 돌려 본 것은 Windows x64와 Linux x64이고, macOS x64는 CI의 Intel 러너에서만 돌았습니다.

설치 방법은 세 가지입니다.

- **npm에서:** 0.1.2가 2026년 12월 18일에 [`@sinsickworks/raven`](https://www.npmjs.com/package/@sinsickworks/raven)으로 npm에 배포됐고, `latest` 태그가 붙어 있습니다.

  ```sh
  npm install -g @sinsickworks/raven
  raven --version
  ```

- **GitHub에서:** 태그 `v0.1.2`는 배포된 패키지와 내용이 같은 커밋입니다. `#v0.1.2`를 빼면 지금의 `main`을 설치합니다.

  ```sh
  npm install -g github:sinsickworks/raven-mcp#v0.1.2
  raven --version
  ```

- **저장소를 받아서:** 데모, 테스트, 개발에 필요합니다. 이것들은 패키지에 들어 있지 않습니다. 아래 `raven` 대신 `node bin/raven.js`로 실행합니다.

  ```sh
  git clone https://github.com/sinsickworks/raven-mcp.git
  cd raven-mcp
  npm install
  node bin/raven.js --version
  ```

npm에 있는 `raven-mcp` 패키지는 이름만 비슷한 다른 프로젝트입니다. 이 프로젝트의 이전 버전을 GitHub에서 설치했다면 `npm uninstall raven-mcp`로 먼저 지웁니다. 그 패키지도 `raven` 명령을 설치하기 때문입니다.

## 2. 데모(한 기계, 약 10초)

저장소를 받은 폴더에서만 됩니다.

```sh
npm run demo
```

이 기계에서 `seoul`과 `busan` 두 노드를 별도 프로세스와 별도 폴더로 띄웁니다. 실제 WebRTC로 짝을 짓고, 스크립트로 움직이는 MCP 클라이언트 두 개가 에이전트 역할을 합니다. 다음 순서로 진행됩니다.

1. `busan` 에이전트가 세션을 다시 시작한 뒤 받은편지함을 읽지 않고 일을 마쳤다고 표시합니다(버그).
2. `seoul`의 `why_not_applied`가 실패와 원인을 보여 줍니다.
3. 세션 시작 때 받은편지함을 읽도록 고치면 통과로 바뀝니다.
4. 영수증이 유실된 변경은 "대기"로 남습니다. 재시작 뒤 다시 보내지고, 받는 노드는 이미 저장한 변경의 사본을 건너뜁니다.

옵션은 `npm run demo -- <옵션>`으로 줍니다.
- `--ascii`: 기호를 ASCII로 바꿔 출력합니다.
- `--keep --dir <새 폴더>`: 두 노드의 폴더를 남겨 직접 들여다봅니다. `--dir`에는 아직 없는 폴더를 줍니다. 그 위 폴더는 있어야 합니다. 이미 있는 폴더는 거부합니다.

## 3. 두 기계에서 쓰기

이 경로는 만들어져 있지만, 실제 두 기계 사이에서는 아직 시험하지 않았습니다.

예: 서울의 내 노트북(`seoul`)과 부산의 동료 데스크톱(`busan`).

**각 기계에서 노드 만들기와 실행**

```sh
raven init --label seoul
raven up
```

- `raven up`은 그 터미널에서 계속 돕니다. Ctrl+C나 다른 터미널의 `raven stop`으로 끝냅니다. 운영체제 서비스로 등록하는 기능은 없습니다.
- 같은 사내망이나 같은 VPN처럼 서로 직접 닿는 네트워크라면 추가 설정이 필요 없습니다.
- 서로 다른 네트워크라면 `--stun stun:<호스트>:<포트>`로 STUN 서버를 지정합니다. 이 버전은 TURN을 지원하지 않습니다. 그래서 직접 연결이 막힌 네트워크(대칭형 NAT 등) 사이에서는 붙지 않습니다.
- `--relay https://<릴레이>`를 주면 끊긴 뒤 자동으로 다시 붙습니다(5절).
- 노드 폴더는 기본이 `~/.raven`입니다. `--home <폴더>`나 환경 변수 `RAVEN_HOME`으로 바꿀 수 있습니다.

**짝짓기(코드 두 개)**

1. `seoul`에서 `raven invite`를 실행합니다. 출력된 초대 코드를 메신저처럼 신뢰할 수 있는 채널로 동료에게 보냅니다. 30분 동안 유효합니다.
2. `busan`에서 `raven accept`를 실행하고 코드를 붙여 넣습니다. 출력된 회신 코드를 돌려보냅니다.
3. `seoul`에서 `raven accept`를 실행하고 회신 코드를 붙여 넣습니다. 짝이 지어지고 연결됩니다.
4. 양쪽에서 `raven peers`가 보여 주는 **안전 번호**(숫자 열 자리)를 전화나 대면으로 비교합니다. 다르면 누군가 코드를 바꿔치기한 것입니다.

코드에는 그 기계의 네트워크 주소가 들어 있습니다. 공개된 곳에 올리지 마세요. 코드는 화면에만 출력되고 디스크에 저장되지 않습니다. 코드를 인자 대신 붙여 넣기로 받기 때문에 셸 기록에도 남지 않습니다.

**다시 짝짓기와 짝 해제**

- 짝짓기가 중간에 끊겼다면 `raven invite`부터 다시 합니다. 예를 들어 `seoul` 노드가 회신 코드를 받기 전에 다시 시작된 경우입니다. 이미 짝인 노드와 다시 짝을 지으면 새 연결 시도로 처리합니다.
- `raven forget busan`은 이 노드에서만 짝을 풉니다.
  - `busan`이 보내는 코드는 거부합니다.
  - `busan`과 주고받은 변경은 에이전트와 판정에서 숨깁니다.
  - 기록은 지우지 않습니다. 같은 노드와 다시 짝을 지으면 돌아옵니다.
  - 상대 노드는 짝을 그대로 두고 계속 다시 연결하려 합니다. 상대 쪽에서도 `raven forget`을 실행해야 합니다.
- 변경 ID에는 보낸 노드의 라벨이 들어갑니다. 그래서 짝을 푼 상대가 변경을 보낸 적이 있으면, 라벨이 같은 다른 노드는 이 노드와 짝을 지을 수 없습니다. 새로 만드는 노드에는 다른 라벨을 줍니다.

**에이전트 연결(MCP)**

에이전트 클라이언트의 MCP 설정에 다음을 추가합니다. `node`, 절대 경로, `--home`으로 띄우는 형태이고, 테스트가 쓰는 형태입니다.

```json
{
  "mcpServers": {
    "raven": {
      "command": "node",
      "args": ["/절대/경로/bin/raven.js", "mcp", "--home", "/절대/경로/노드-폴더"]
    }
  }
}
```

- 저장소를 받았다면 경로는 `<저장소>/bin/raven.js`입니다.
- 전역 설치했다면 `<전역 루트>/@sinsickworks/raven/bin/raven.js`입니다. 전역 루트는 `npm root -g`가 알려 줍니다.
- 노드 폴더가 기본값(`~/.raven`)이면 `--home`과 그 값은 뺍니다.
- `"command": "raven", "args": ["mcp"]`는 더 짧지만, 클라이언트가 `PATH`에서 `raven`을 찾을 수 있어야 합니다. 이 형태는 에이전트 클라이언트에서 시험하지 않았습니다.

에이전트에게 다음 습관을 지시하세요. 데모의 버그는 첫 단계를 빠뜨린 경우입니다.

1. 세션을 시작하면 `inbox`를 부릅니다.
2. 읽은 변경마다 처리한 뒤 `apply`를, 하지 않기로 했으면 이유와 함께 `skip`을 부릅니다.
3. 일을 마치면 `checkpoint`를 부릅니다.

0.1.2부터 `apply`와 `skip`은 같은 세션이 `inbox`로 읽은 변경에만 됩니다. 받은 변경의 본문은 "다른 에이전트가 쓴 신뢰할 수 없는 자료"로 표시되어 건네집니다.

## 4. 전달 확인

```sh
raven status                         # 노드, 짝, 받은편지함, 보낸 변경 요약
raven delivery [--peer busan]        # 보낸 변경마다 단계와 판정
raven why busan [--since last_link]  # 한 상대에 대해 반영되지 않은 변경과 원인, 반대 방향 미처리 목록
```

종료 코드는 0 정상, 1 실패, 2 대기, 3 실행 오류, 64 사용법 오류입니다. `--json`은 기계용 출력, `--detail`은 증거 목록까지 보여 줍니다. `--since`는 `all`(기본), `last_link`, `last_session` 가운데 하나입니다.

| 판정 | 뜻 |
| --- | --- |
| pass | 상대 에이전트가 읽은 뒤 한 번 반영했다고 보고했거나, 이유를 적고 건너뛰었습니다. |
| fail | 상대 에이전트의 확인 지점에 읽지 않음 또는 처리하지 않음으로 남았거나, 반영했다는 보고가 두 번 왔습니다. |
| pending | 아직 증거가 부족합니다. 시간이 지나도 실패로 바꾸지 않습니다. 반영 보고는 왔는데 그 앞의 읽음 기록이 없는 경우도 여기에 듭니다. |

pass는 "상대 에이전트가 그렇게 보고했다"는 뜻입니다. 작업 결과가 맞는지는 Raven이 판단하지 않습니다.

원인은 상대 노드가 보낸 기록이 뒷받침할 때만 붙습니다. 예: "1번 세션은 받은편지함을 읽었는데 2번 세션은 읽지 않았다". 도착 영수증이 없다는 사실만으로 "전송 실패"라고 하지 않습니다.

## 5. 다시 연결하기

- **릴레이가 없을 때:** `raven connect busan`으로 제안 코드를 만들어 보냅니다. 상대가 `raven accept`로 응답 코드를 돌려주면 그 코드를 `raven accept`합니다. 그동안 보내지 못한 변경은 연결되는 즉시 나갑니다.
- **릴레이가 있을 때:** 두 노드가 같은 릴레이를 쓰면 저절로 다시 붙습니다. 릴레이를 거치는 것은 상대의 공개 키로 봉인하고 내 키로 서명한 연결 제안뿐입니다. 릴레이는 그 내용도, 변경 내용도 볼 수 없습니다. 다만 어떤 노드 ID가 언제 접속했는지와 접속 IP는 압니다.
- **릴레이 띄우기:** 릴레이는 직접 띄웁니다. 이 프로젝트가 운영하는 공개 릴레이는 없습니다. `raven relay --port 8787`로 띄우고, 다른 기계가 쓰게 하려면 TLS 리버스 프록시 뒤에 두고 `https://` 주소를 씁니다. 평문 `http://`는 이 기계(`localhost`, `127.0.0.1`)에만 허용됩니다.
- **설정 바꾸기:** `raven config --relay <주소>`나 `raven config --stun <주소>`로 바꾼 뒤 노드를 다시 시작합니다. `--no-relay`와 `--no-stun`은 설정을 지웁니다.

## 6. 라이브러리로 쓰기

```js
import { connectControl, EXIT } from '@sinsickworks/raven';
```

예제는 `examples/`에 있습니다. 저장소에서는 `examples/`, 설치한 패키지에서는 `node_modules/@sinsickworks/raven/examples/`입니다.

- `scripted-agent.js --home <노드 폴더> [--once]`: 언어 모델이 아닌 프로그램이 에이전트 역할을 합니다.
- `delivery-gate.js --peer <상대> [--home <노드 폴더>]`: 판정을 종료 코드로 돌려주어 스크립트의 관문으로 씁니다.

`RavenNode`, `createRelay`, `judge`, `whyNotApplied`도 가져다 쓸 수 있습니다.

## 7. 문제 해결

| 증상 | 확인할 것 |
| --- | --- |
| `Not connected to busan yet` | 두 노드가 모두 `raven up` 상태인지, 서로 닿는 네트워크인지, 다른 네트워크라면 STUN을 설정했는지 확인합니다. Windows에서 처음 실행할 때 방화벽 허용 창이 뜨면, 다른 기계에서 들어오는 연결을 받을 수 있도록 허용해야 합니다. |
| `link opening`, `The link to busan is opening`(0.1.3부터, 배포 전) | 연결은 됐고, 상대 노드가 받을 준비가 됐다고 알리기를 기다리는 중입니다. 그동안 보낸 변경은 저장되어 있다가 알림이 오면 저절로 나갑니다. 10초 안에 알림이 없으면 연결을 닫고 `link down`이 됩니다. 그 뒤에는 바로 위 줄처럼 확인합니다. |
| `The Raven node is not running` | 그 폴더의 노드를 `raven up`으로 실행합니다. |
| `This code has expired` | 초대는 30분, 재연결 제안은 10분 동안 유효합니다. 새 코드를 받습니다. |
| 이름 충돌(`also called`, `A different peer is already called`) | 두 노드의 라벨이 같거나, 다른 짝이 이미 그 라벨을 씁니다. 한쪽을 다른 라벨로 새로 만듭니다. 이미 짝인 노드와 다시 짝을 짓는 것은 허용됩니다. |
| `This reply does not answer an invite that this node still has open` | 초대가 이미 쓰였거나, 만료됐거나, 초대한 노드가 그사이 다시 시작됐습니다. `raven invite`부터 다시 합니다. 상대가 이미 짝으로 기록했어도 다시 짝을 지을 수 있습니다. |
| `keeps changes from a different node that was also called` | 짝을 푼 노드가 같은 라벨로 보낸 변경이 이 노드에 남아 있습니다. 새 노드는 다른 라벨로, 새 폴더에 다시 만들어야 합니다(`raven init --label <이름>`). |
| `Read the change through inbox in this session before reporting an outcome` | 에이전트가 이 세션에서 `inbox`로 읽지 않은 변경에 `apply`나 `skip`을 불렀습니다. 세션을 시작할 때 `inbox`부터 부르게 합니다. |
| `could not prove that it is this Raven node` | 노드의 제어 연결 이름에서 답한 것이 이 노드라는 것을 증명하지 못했습니다. 다른 프로그램이 그 이름을 차지했거나, 노드가 다른 폴더에서 또는 0.1.0으로 실행 중입니다. 비밀은 보내지 않았습니다. 그 프로세스를 끝내고 `raven up`으로 다시 띄웁니다. |
| `did not finish within 5 seconds` | 노드가 바빠서 답하지 못했거나, 다른 프로그램이 그 자리에서 답하지 않고 있습니다. 비밀은 보내지 않았습니다. 다시 해 보고, 계속되면 노드 프로세스와 그 자리를 차지했을 수 있는 프로그램을 끝낸 뒤 `raven up`으로 다시 띄웁니다. |
| 0.1.0에서 올린 뒤 `could not prove` 또는 `A Raven node is already running for this home` | 0.1.0 노드가 아직 돌고 있습니다. 새 버전의 `raven stop`으로는 멈출 수 없습니다. `raven up`을 실행한 터미널에서 Ctrl+C로 끝내거나 그 프로세스를 끝낸 뒤 다시 `raven up`합니다. 올리기 전에 `raven stop`으로 멈추면 이 문제가 생기지 않습니다. 에이전트 클라이언트가 이미 띄운 0.1.0 `raven mcp`는 `refused this agent`라고 알리므로 에이전트 클라이언트도 다시 시작합니다. |
| macOS·Linux에서 0.1.2로 올린 뒤, 노드가 돌고 있는데 `The Raven node is not running` | 이전 버전 노드는 제어 소켓을 자기 임시 폴더(`TMPDIR`)에 두었고, 0.1.2는 `/tmp`에서 찾습니다. 이전 노드가 아직 돌고 있으면 새 명령은 그 노드를 찾지 못합니다. `raven up`을 다시 실행하지 말고, 이전 노드를 띄운 터미널에서 Ctrl+C로 끝내거나 그 프로세스를 끝낸 뒤 `raven up`합니다. 올리기 전에, 노드를 띄운 그 환경에서 `raven stop`으로 멈추면 이 문제가 생기지 않습니다. Windows는 해당하지 않습니다. |
| 버전을 올린 뒤 동작이 이상함 | CLI, MCP 어댑터, 노드는 같은 버전이어야 합니다. `raven stop`으로 노드를 멈추고, 설치한 뒤 `raven up`과 에이전트 클라이언트를 다시 시작합니다. |
| 판정이 계속 pending | `raven why <상대> --detail`로 어느 단계에서 멈췄는지 봅니다. 상대 에이전트가 `inbox`, `apply`, `checkpoint`를 부르는지 확인합니다. |
