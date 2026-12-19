# WHOOP band protocol, as implemented in `src/band`

This file is the reference for the connection and sync code. It describes what the pure
protocol core in this folder builds and decodes, and the order in which a client has to talk
to the band. Nobody working on Ember has had a band in hand: everything here comes from
reading other people's projects. Read the evidence tags before trusting a line.

Researched November to December 2026. Firmware changes can make any of it stale.

## 0. How to read this file

### Evidence tags

Every statement or table row ends with a tag in square brackets: level, then source.

| Tag | Meaning |
|---|---|
| **A** | Shown against a real WHOOP 5.0 / MG: a captured frame, a reply from a real band, or a client whose authors report it working on hardware. |
| **A4** | The same strength of evidence, but from a real WHOOP 4.0. For a WHOOP 5.0 it counts as B. |
| **B** | Implemented or documented in a source, not shown against a real band of that generation. |
| **C** | Speculative: a single description, an inference, or my own recommendation. |
| **P** | A property of Web Bluetooth or of the phone's operating system, not of the band. |

Sources are named by repository (list with licences in section 9). "Ember tests" means the
statement is checked by the unit tests in this folder against the vectors in `testdata/`.

### Words

- **WHOOP 5.0** (`'whoop5'`): WHOOP 5.0 and WHOOP MG, also called gen5 or "Maverick" in sources.
- **WHOOP 4.0** (`'whoop4'`): gen4, "Harvard" in sources.
- **Frame**: one complete envelope with its checksums. **Inner packet**: what the envelope
  carries, starting with the packet type byte. All layouts below use **inner offsets**;
  add 8 for a WHOOP 5.0 frame offset and 4 for a WHOOP 4.0 frame offset.
- All multi-byte numbers are little-endian. `u8/u16/u32`, `i16/i32`, `f32` have their usual meaning.

## 1. GATT

### 1.1 Custom service

| | WHOOP 5.0 / MG | WHOOP 4.0 |
|---|---|---|
| Service | `fd4b0001-cce1-4033-93ce-002d5875f58a` [A: NOOP, mihirsavadi, LeonardSEO] | `61080001-8d6d-82b8-614a-1c8cb0f8dcc6` [A4: whoomp, OpenStrap, atria] |
| Command write | `fd4b0002-…` | `61080002-…` |
| Command responses (notify) | `fd4b0003-…` | `61080003-…` |
| Events (notify) | `fd4b0004-…` | `61080004-…` |
| Data (notify) | `fd4b0005-…` | `61080005-…` |
| Diagnostics (notify) | `fd4b0007-…` | `61080007-…` |

The characteristic UUIDs differ from the service UUID only in the fourth digit of the first
group. Roles [A: NOOP for WHOOP 5.0; A4: whoomp, OpenStrap for WHOOP 4.0]:

| Role (`CharacteristicRole`) | Carries | Notes |
|---|---|---|
| `commandWrite` (…0002) | COMMAND (35) frames from the host | Write **with response** [A: NOOP]. The first such write is what needs the encrypted link (section 6.2). |
| `commandResponse` (…0003) | COMMAND_RESPONSE (36) | |
| `events` (…0004) | EVENT (48) | |
| `data` (…0005) | REALTIME_DATA (40), HISTORICAL_DATA (47), METADATA (49, 56), CONSOLE_LOGS (50); EVENT (48) can show up here during a history transfer | Live type-40 packets are on …0005 [A: mihirsavadi]. |
| `diagnostics` (…0007) | Firmware crash and diagnostic chunks | Not decoded. A failed subscription here must not abort the connection [B: NOOP]. |

**Route by packet type, never by characteristic.** [A: NOOP routes this way; the band has been
seen sending events on the data characteristic.] Use one `Deframer` per notify characteristic:
a frame never continues on another characteristic [B: all clients reassemble per characteristic].

Subscribe order: `commandResponse`, `events`, `data`, `diagnostics`
(`notifyCharacteristics(generation)`). NOOP subscribes all of them before the first write and
subscribes again after the hello write has been acknowledged, because a band refuses
subscriptions made before the link is encrypted [A: NOOP]. whoof subscribes data, responses,
events [B: whoof, untested on a WHOOP 5.0]. The order is not known to matter [C].

### 1.2 Standard services

Readable without the encrypted link [A: mihirsavadi, NOOP].

| Service | Characteristic | Use |
|---|---|---|
| Heart Rate `0x180D` | Measurement `0x2A37` (notify), Body Sensor Location `0x2A38` | Live heart rate and R-R. Decode with `parseHeartRateMeasurement`. See 4.6 for the R-R unit and 3.9 for when it is silent. |
| Battery `0x180F` | Level `0x2A19` (read, notify) | One byte, 0 to 100. A WHOOP 4.0 may report a constant 100 here [B: NOOP]. |
| Device Information `0x180A` | Model `0x2A24`, Firmware `0x2A26`, Hardware `0x2A27`, Software `0x2A28`, Manufacturer `0x2A29` | The model string of a real WHOOP MG is `MG`; the hardware revision of a WHOOP 5.0 reads like `WG50_r52` [A: NOOP, mihirsavadi]. Serial `0x2A25` is on the Web Bluetooth blocklist and cannot be read from a browser [P: WebBluetoothCG `gatt_blocklist.txt`]; take the serial from the name or the hello reply. |

`STANDARD` in `profiles.ts` has the full lower-case UUID strings; `standardUuid(0x180d)` expands a short one.

### 1.3 What `requestDevice` needs

`requestDeviceOptions()` returns:

- `filters`: the WHOOP 5.0 service, the WHOOP 4.0 service, and `namePrefix: 'WHOOP'`. A band
  whose owner renamed it only matches by service. Both generations advertise their service
  UUID [A: NOOP scans by it on both; A4: whoomp filters by it in Web Bluetooth].
- `optionalServices`: both custom services and the three standard ones. Web Bluetooth only lets
  a page open services listed here at request time [P].

### 1.4 Telling the generations and models apart

1. After connecting, ask for the custom services in `GENERATION_PROBE_ORDER` (`whoop5`, then
   `whoop4`); the first `getPrimaryService()` that resolves decides. `generationFromServiceUuids()`
   does the same for a list of UUIDs. This is the reliable test [A / A4: the service UUIDs].
2. The advertised name is only a hint: `WHOOP 5AG…` or `WHOOP 5AM…` for a WHOOP 5.0 / MG,
   `WHOOP 4A…`, `4B…`, `4C…` for a WHOOP 4.0 (`generationFromName`, `serialFromName`) [A: mihirsavadi
   "name is WHOOP + serial"; A4: whoomp, OpenStrap]. A renamed band gives `null`.
3. Model from the serial (`modelFromSerial`): prefix `5AM` = WHOOP MG, `5AG` = WHOOP 5.0
   [A: NOOP], `4…` = WHOOP 4.0. NOOP treats the model string `0x2A24` as the stronger signal for an MG.
4. Neither service present: treat the device as a plain heart-rate strap (`'hrs'`) and use 1.2 only.

`detectGeneration(bytes)` tells the generation of a stored frame from its envelope (Ember tests).

## 2. Envelopes

### 2.1 WHOOP 4.0

| Frame offset | Size | Field |
|---|---|---|
| 0 | 1 | `0xAA` start of frame |
| 1 | 2 | length, u16 = inner length + 4 |
| 3 | 1 | CRC-8 over bytes 1..2 |
| 4 | n | inner packet |
| 4 + n | 4 | CRC-32 over the inner packet, u32 |

Total frame length = length field + 4 [A4: 175 frames from whoomp, openwhoop, OpenStrap,
atria, whoop4-ble pass; Ember tests against the committable subset].

Padding: the official app zero-pads the inner packet to a multiple of 4; every captured
command is 4 or 12 inner bytes [A4: OpenStrap/research HCI capture, atria, the bWanShiTong blog].
An unpadded, empty SEND_HISTORICAL_DATA (3 inner bytes) was ignored by a band [A4: blog].
`encodeFrame('whoop4', …)` pads by default; `{ pad: false }` exists only for the two clock
commands of 3.4. The deframer accepts both.

### 2.2 WHOOP 5.0 / MG

| Frame offset | Size | Field |
|---|---|---|
| 0 | 1 | `0xAA` start of frame |
| 1 | 1 | `0x01` format |
| 2 | 2 | declared length, u16 = padded inner length + 4 |
| 4 | 1 | destination: `00` on what the host writes, `01` on what the band sends |
| 5 | 1 | source: `01` on what the host writes, `00` on what the band sends |
| 6 | 2 | CRC-16/MODBUS over bytes 0..5, u16 |
| 8 | n | inner packet, zero-padded to a multiple of 4 |
| 8 + n | 4 | CRC-32 over the padded inner packet, u32 |

Total frame length = declared length + 8; the smallest frame is 16 bytes [A: 60 frames from
NOOP, LeonardSEO, OpenStrap pass, 32 of them captured from real bands; the fixed hello and the
history acknowledgement are reproduced byte for byte by `commands.ts`]. Bytes 4..5 are read as
destination and source by LeonardSEO; they are reported as `Frame.direction` and never used to
accept or reject a frame [B].

Because of the padding, a body cannot be told from its padding by length: decoders read fixed
offsets and declared lengths, never "the rest of the frame".

### 2.3 Checksums (`crc.ts`)

| Name | Parameters | Check value for ASCII `123456789` |
|---|---|---|
| CRC-8 | poly `0x07`, init `0x00`, no reflection, no final XOR | `0xF4` |
| CRC-16/MODBUS | poly `0x8005` reflected (`0xA001`), init `0xFFFF`, no final XOR | `0x4B37` |
| CRC-32 | the zlib / IEEE one: reflected `0xEDB88320`, init and final XOR `0xFFFFFFFF` | `0xCBF43926` |

Protocol vectors: CRC-16 of `aa 01 08 00 00 01` = `0x71E6` (the hello header), CRC-8 of
`08 00` = `0xA8`, CRC-32 of `23 01 91 01` = `0x8D5C3E36` [A; Ember tests, 24 cases].

### 2.4 Reassembly (`Deframer`)

A notification is not a frame. With an MTU of 247 [A: mihirsavadi, Android] a notification holds
at most 244 bytes; the largest frames are 2140 bytes (WHOOP 5.0 raw optical) and 1928 bytes
(WHOOP 4.0 motion), and several small frames can share one notification.

Rules, as the working clients do it [A: NOOP; B: OpenStrap]:

1. Drop bytes in front of a `0xAA`.
2. Check the header (CRC-8 or CRC-16, format byte, length within bounds) before trusting the length.
3. Wait until the whole frame is there; deliver it only if the CRC-32 matches.
4. After any failed check skip exactly one byte and search again. Never skip by the length a
   damaged frame claimed: a real frame may start inside it.
5. Bounds: at most 8192 bytes for WHOOP 5.0 and 4096 for WHOOP 4.0; a header claiming more is garbage.

`Deframer.push(chunk, nowMs?)` returns `{ frames, problems }` and never throws. Problems are
`garbage`, `crc32` (with stored and computed value and the packet type the frame claimed),
`unknown-format` and `timeout`. With `partialTimeoutMs` set and clock readings passed to
`push`, a frame left unfinished by a lost notification is abandoned after that pause; without
it the stream self-heals only when later bytes fail the checksum. Call `reset()` on every
reconnect. Ember tests: 26 reassembly cases for both generations and seeded fuzzing with
random chunking, injected garbage and single-bit damage.

### 2.5 Sequence numbers

- Inner byte 1 of a COMMAND is a u8 the host picks: start anywhere, add 1 per command, wrap
  255 to 0 (`nextSeq`) [A: NOOP; A4: OpenStrap capture uses 0, 1, 2, 3, 4].
- The WHOOP 5.0 hello is always sent with seq 1 (`GEN5_HELLO_SEQ`): the frame
  `aa0108000001e67123019101363e5c8d` is the one every working client writes first [A: NOOP, mihirsavadi, goose].
- A COMMAND_RESPONSE has its own band-side counter in inner byte 1 and echoes the command's
  seq in inner byte 3. Match replies on **(opcode, origin seq)** (`ParsedResponse.cmd`, `.originSeq`) [A: NOOP real replies].
- Inner byte 1 of every other packet from the band is a band-side counter, except on
  HISTORICAL_DATA where it is the record version [A].

## 3. Commands and replies

### 3.1 Inner layout

| Packet | Layout |
|---|---|
| COMMAND (35) | `[35][seq][opcode][body…]` |
| COMMAND_RESPONSE (36) | `[36][band seq][opcode][origin seq][result][body…]`, body from inner 5 |

Result codes: 0 FAILURE, 1 SUCCESS, 2 PENDING, 3 UNSUPPORTED [A: NOOP real replies show 0, 1, 2;
3 is B: OpenStrap]. PENDING means a second response with the same opcode and origin seq carries
the answer. `parseFrame` only fills value fields (`clock`, `battery`, `hello`, `version`,
`dataRange`, `advertisingName`) when the result is SUCCESS and the body has the known shape.

Packet types: 35 COMMAND, 36 COMMAND_RESPONSE, 40 REALTIME_DATA, 43 REALTIME_RAW_DATA,
47 HISTORICAL_DATA, 48 EVENT, 49 METADATA, 50 CONSOLE_LOGS, 51 / 52 IMU streams,
56 METADATA in its WHOOP 5.0 variant; 37, 38, 53, 54, 55 belong to the battery pack [B: NOOP, OpenStrap enums].

### 3.2 The allowlist

`buildCommand(generation, opcode, seq, body)` is the only thing in this module that produces a
COMMAND frame. It refuses every opcode that is not in `SAFE_COMMANDS` for the generation and
every body that is not exactly the listed shape, by throwing `CommandRefusedError`.

| Opcode | Name | Generations | Body | Effect | Builder |
|---|---|---|---|---|---|
| 3 | TOGGLE_REALTIME_HR | both | `01` on, `00` off | session | `setRealtimeHr` |
| 7 | REPORT_VERSION_INFO | 4.0 | `00` | read | `reportVersion` |
| 10 | SET_CLOCK | both | `[u32 unix seconds][00 00 00 00]` | persistent | `setClock` |
| 11 | GET_CLOCK | both | `00` (or nothing) | read | `getClock` |
| 14 | TOGGLE_GENERIC_HR_PROFILE | both | `01` on, `00` off | persistent | `setHrBroadcast` |
| 20 | ABORT_HISTORICAL_TRANSMITS | both | `00` | session | `abortHistory` |
| 22 | SEND_HISTORICAL_DATA | both | `00` | session | `startHistory` |
| 23 | HISTORICAL_DATA_RESULT | both | `01` + 8-byte token | persistent | `ackHistory` |
| 26 | GET_BATTERY_LEVEL | both | `00` | read | `getBatteryLevel` |
| 34 | GET_DATA_RANGE | both | `00` | read | `getDataRange` |
| 35 | GET_HELLO_HARVARD | 4.0 | `00` | read | `hello` |
| 76 | GET_ADVERTISING_NAME_HARVARD | 4.0 | `00` | read | `getAdvertisingName` |
| 141 | GET_ADVERTISING_NAME | 5.0 | `01` | read | `getAdvertisingName` |
| 145 | GET_HELLO | 5.0 | `01` | read | `hello` |
| 146 | SET_CLOCK_NEW | 5.0 | `01` + `[u32 seconds][u16 sub-seconds]` | persistent | `setClock(…, { variant: 'new' })` |
| 147 | GET_CLOCK_NEW | 5.0 | `01` | read | `getClock(…, { variant: 'new' })` |

`DO_NOT_SEND` names the commands that exist and must never be written, with the reason:
firmware load and install (both generations' sets), reboot and power cycle, FORCE_TRIM (the
official "erase device" and pointer reset), SET_READ_POINTER, FORGET_BONDS, ship mode, sensor
and gauge calibration, stored settings, renaming, alarms and haptics, the permanent raw-data
toggles, certificate and lock commands, raw sensor floods, and ENTER_HIGH_FREQ_SYNC (after
which one project saw history stop arriving [A: NOOP]). No source publishes an opcode for ship
mode (only events 37 to 39 show the state exists), so that row has `cmd: null`; it is
unreachable because every opcode off the allowlist is refused.

### 3.3 Hello

Command: WHOOP 5.0 `GET_HELLO (145)` body `01`; WHOOP 4.0 `GET_HELLO_HARVARD (35)` body `00`.
Reply body (from inner 5) [B for the offsets: OpenStrap's fixed map, the WHOOP 4.0 part also
whoomp; A: mihirsavadi confirms a real WHOOP 5.0 returns serial, a device key hash and the
current time; no real hello reply is in the test vectors because it holds a serial and key material]:

| Body offset | Size | Field | `HelloReply` |
|---|---|---|---|
| 0 | 1 | revision | `revision` |
| 1 | 4 | battery, tenths of a percent | `batteryPercent` |
| 5 | 1 | bit 0 = charging | `charging` |
| 6 | 4 | band clock, unix seconds | `clock.unix` |
| 10 | 4 | sub-seconds (low 16 bits used) | `clock.subsec` |
| 14 | 11 | serial, ASCII, NUL-terminated | `serial` |
| 25..78 | | WHOOP 5.0: device key material. Never decoded, never logged. | |
| 91, 92, 93 | 1 each | WHOOP 5.0: firmware major, minor, build | `firmware` ("50.42.1.0") |
| 94 | 4 | WHOOP 5.0: firmware fourth number | |
| 101 | 1 | WHOOP 5.0: standard heart-rate broadcast on | `hrBroadcast` |
| 102 | 1 | WHOOP 5.0: on wrist (1) | `wristOn` |

The WHOOP 5.0 tail is only read when the body is at least 104 bytes. The whole `body` of a
hello response is in `ParsedResponse.body`: do not write it to logs or to a shared export.

WHOOP 4.0 firmware comes from `REPORT_VERSION_INFO (7)`: body `[0] revision`, then two versions
of four u32 each, main processor at 1 and Bluetooth processor at 17 (`VersionReply.harvard`,
`.boylston`) [A4: whoomp, openwhoop].

### 3.4 Clock

The band counts unix seconds (UTC, epoch 1970-01-01) and a sub-second count in 1/32768 s
[A: every timestamped real frame decodes to sensible times this way].

**Why it matters:** a WHOOP 5.0 whose clock is not set discards sensor data; history transfers
then "succeed" with metadata only [B: NOOP]. A WHOOP 4.0 that lost its clock stamps records
from 1970/71 [A4: NOOP].

| | Command | Reply body |
|---|---|---|
| SET_CLOCK (10) | `[u32 seconds][00 00 00 00]` | none needed; result SUCCESS |
| GET_CLOCK (11) | `00` | `[u32 seconds][u32 sub-seconds]` |
| SET_CLOCK_NEW (146), 5.0 | `01 [u32 seconds][u16 sub-seconds]` | |
| GET_CLOCK_NEW (147), 5.0 | `01` | `[01][u32 seconds][u16 sub-seconds]` |

Evidence and choices:

- **Opcodes on WHOOP 5.0.** 10 / 11 are the default (`variant: 'classic'`): NOOP's connect path
  sends SET_CLOCK (10) on real WHOOP 5.0 bands [A], and LeonardSEO has 49 real replies to
  GET_CLOCK (11) with the seconds at body offset 0 [A]. 146 / 147 are listed as the current pair
  in the official app's command table for firmware 50.42.1.0 but no client studied sends them
  [C]; they are available as `variant: 'new'`. If 10 or 11 comes back UNSUPPORTED or unanswered,
  try the new pair.
- **SET_CLOCK body.** One description lists a u16 sub-second count in the two bytes after the
  seconds [B]. The only shape shown accepted by real bands has zeros there: NOOP's WHOOP 5.0 send
  [A] and a capture of the official app on a WHOOP 4.0 whose band answered SUCCESS [A4: atria].
  `setClock` therefore sends the nearest whole second and zeros (at most 0.5 s off), and the
  allowlist refuses anything else for opcode 10.
- **WHOOP 4.0 firmware differences.** NOOP reports that firmware 41.17.x only acts on the
  12-byte inner packet (seconds plus five zero bytes, which is what padding produces) and on
  GET_CLOCK with body `00`, while newer WHOOP 4.0 firmware only acts on the unpadded shapes
  (11-byte inner SET_CLOCK, 3-byte inner GET_CLOCK) and acknowledges the padded SET_CLOCK
  without taking it [A4: NOOP]. NOOP sends both shapes each time. `{ whoop4Form: 'short' }`
  builds the unpadded ones. Three other sources each end the WHOOP 4.0 SET_CLOCK differently
  (five zeros, a sub-second count, a single `01`); only the five-zero form is shown acknowledged.
- `clockOffsetFor(bandUnix, phoneUnix)` gives the seconds to add to a lost clock's timestamps;
  pass it as `ParseOptions.clockOffsetSeconds`. It returns 0 for a plausible band clock.

### 3.5 Battery

- `GET_BATTERY_LEVEL (26)` body `00`. WHOOP 4.0 reply: u16, tenths of a percent [A4: whoomp,
  openwhoop]. WHOOP 5.0 reply: whole percent in the first byte; the one real reply available
  reads 47 on firmware 50.38.1.0 [A: NOOP], which as tenths would be 4.7 %. `BatteryReply.raw`
  keeps the number as sent. One reply is thin evidence: see open question 6.
- The hello reply and BATTERY_LEVEL events (4.1) carry tenths of a percent on both generations.
- Standard battery service `0x2A19`: one byte, `parseBatteryLevel`.

### 3.6 Data range

`GET_DATA_RANGE (34)` body `00`. A WHOOP 5.0 first answers PENDING (2) with no body, then
SUCCESS with a 65-byte body [A: NOOP, real replies from several bands; LeonardSEO has 589]:

| Body offset | Field | `DataRangeReply` |
|---|---|---|
| 0 | revision (1) | `revision` |
| 1 | ring boundary | |
| 5 | read page | `readPage` |
| 9 | write page (newest data) | `writePage` |
| 13 | trim page (oldest data a transfer will serve) | `trimPage` |
| 17 | wrap count | `wrapCount` |
| 21 | capacity in pages (131072 on every WHOOP 5.0 seen) | `capacityPages` |
| 33 | oldest clock, unix seconds | `oldestUnix` |
| 57 | newest clock, unix seconds | `newestUnix` |

All u32. Backlog as the official app computes it: `write − trim`, wrapping through the capacity
(`pagesBehind`) [B: LeonardSEO, from the official app; the three real replies in the research
vectors give 494, 2 and 8 pages]. A page is 4096 bytes [A: LeonardSEO]. Clock words of 0 or
`0xFFFFFFFF` mean "no usable time" and come back as `undefined`. Whether a WHOOP 4.0 uses the
same layout is not established; the same sanity checks decide, and `dataRange` is `undefined`
when they fail [C].

### 3.7 History commands

- `SEND_HISTORICAL_DATA (22)` body `00`: start or continue sending from the trim position
  [A: NOOP; A4: OpenStrap capture, blog].
- `HISTORICAL_DATA_RESULT (23)` body `01` + the 8-byte token of the HISTORY_END (4.2), copied
  unchanged [A: NOOP's acknowledgement frame for token `41b6010010000000` is reproduced byte for
  byte; A4: NOOP and OpenStrap do the same on WHOOP 4.0 bands]. `ackHistory(generation, seq, end)` takes the parsed end and copies
  `end.token`; it never rebuilds the token from numbers. Two projects (whoof, whoomp) send the
  trim page followed by zeros instead; that drops the second word and is not used [B].
- `ABORT_HISTORICAL_TRANSMITS (20)` body `00`: stops a running transfer and trims nothing [B: NOOP, OpenStrap].

### 3.8 Live heart rate

`TOGGLE_REALTIME_HR (3)` body `01` starts REALTIME_DATA (40) packets about once a second on the
data characteristic, `00` stops them [A: mihirsavadi, NOOP; A4: blog capture]. Turn it off when
the screen that shows it closes. NOOP sends the "on" again every 30 s as a keep-alive [A].

### 3.9 Standard heart-rate broadcast

`TOGGLE_GENERIC_HR_PROFILE (14)` body `01` / `00` switches the standard `0x2A37` notifications
on or off; the band remembers it [A4: blog captures of the official app]. On a WHOOP 5.0 the
opcode is listed as supported but not demonstrated [B]. Sources disagree about the default:
mihirsavadi's WHOOP 5.0 (firmware 50.43.2.0) subscribes to `0x2A37` and stays silent until the
broadcast is enabled [A], NOOP says live heart rate over `0x2A37` works on an unbonded WHOOP 5.0
/ MG [A]. Both can be true if the setting differs between the two bands (the official app has a
"HR broadcast" switch). The hello reply's `hrBroadcast` says which state the band is in [B].
Because it is persistent, only send it when the person asks.

### 3.10 Advertising name

WHOOP 4.0 `GET_ADVERTISING_NAME_HARVARD (76)` body `00`; WHOOP 5.0 `GET_ADVERTISING_NAME (141)`
body `01`. Reply body: `[0] revision, [1] length, [2…] ASCII` [A4: OpenStrap capture; B for WHOOP 5.0].

## 4. What the band sends

### 4.1 Events (type 48)

`[48][seq][event id u8][byte 3][unix u32 @4][sub-seconds u16 @8][payload length u16 @10][payload @12]`
[A: NOOP real frames for ids 3, 14, 123; A4: OpenStrap].

Ids worth handling (`EventId`, `eventName`): 3 BATTERY_LEVEL, 7 CHARGING_ON, 8 CHARGING_OFF,
9 WRIST_ON, 10 WRIST_OFF, 13 RTC_LOST, 14 DOUBLE_TAP, 15 BOOT, 16 SET_RTC, 18 PAIRING_MODE,
23 BLE_BONDED, 24 / 25 heart-rate broadcast enabled / disabled, 33 / 34 live heart rate on /
off, 37 to 39 ship mode, 63 EXTENDED_BATTERY_INFORMATION [B: names from whoomp and OpenStrap
enums; only 3 and 14 are confirmed against real WHOOP 5.0 frames, A]. Ids 48, 61, 62, 110, 112,
115, 116, 120 were seen on a real WHOOP 5.0 without a name [A: LeonardSEO]. An unknown id is
returned with its number and payload.

BATTERY_LEVEL payload: `[0] revision, [1] u16 tenths of a percent, [5] u16 millivolts, [10] charging`
[A: NOOP real frame, 49.9 %, 3833 mV]. Disagreement: OpenStrap reads the id as u16 at inner 2
and the two numbers as u32; the schema LeonardSEO derived from the official app reads a u8 id
and u16 numbers. The upper bytes are zero in every real frame, so the narrow reading is right
under both; inner byte 3 is passed through as `byte3`.

### 4.2 History metadata (type 49, and 56 on WHOOP 5.0)

`[49|56][seq][meta type @2][unix u32 @3][sub-seconds u16 @7][u32 @9][token: 8 bytes @13]`
[A: NOOP and OpenStrap real WHOOP 5.0 frames; A4: four real WHOOP 4.0 end frames in the research
vectors]. A short form
with only the first three bytes exists [B: NOOP synthetic].

| Meta type | Name | `ParsedMetadata.meta` | What to do |
|---|---|---|---|
| 1 | HISTORY_START | `'start'` | A batch follows. Start counting. |
| 2 | HISTORY_END | `'end'` | Batch over. Store it, then acknowledge with `token`. |
| 3 | HISTORY_COMPLETE | `'complete'` | Nothing left. Stop. Do not acknowledge. |

HISTORY_END fields: `token` = inner 13..20 exactly as sent; `trimPage` = its first u32 (the page
the band trims to once acknowledged); `wrapWord` = its second u32 (16, 4, 10, 26 in real frames;
called a wrap count by LeonardSEO [B]); `packetCount` = u32 at inner 9, the number of frames of
all types the band sent in this batch (50 to 75 in real frames) [B: OpenStrap/edge compares it
with what arrived]; `tokenProblem` (see 5.4).

### 4.3 Live heart rate (type 40)

`[40][seq][unix u32 @2][sub-seconds u16 @6][heart rate u8 @8][interval count u8 @9][u16 ms @10…]`,
the same on both generations [A: NOOP real frame, heart rate matched `0x2A37` at the same
instant; A4: whoomp]. `ParsedRealtime.sample` is the gated `BandSample`; it is absent when the
band's clock is implausible, in which case stamp `hrRaw` with the phone's time.

### 4.4 History records (type 47)

Header, both generations: `[47][version @1][flags @2][index u32 @3][unix u32 @7][sub-seconds u16 @11]`
[A / A4]. `index` counts records; consecutive records differ by 1. Use `(index, unixRaw)` to
drop repeats after an interrupted transfer.

**WHOOP 5.0**

| Version | Frame bytes | Content | Decoded | Evidence |
|---|---|---|---|---|
| 18 | 124 | once-a-second summary | yes, `layout: 'summary'`, gives a `BandSample` | A: NOOP real frames from two bands; LeonardSEO: 1 778 209 real records |
| 20 | 2140 | raw optical, 5 blocks of up to 50 samples from two slots | yes, raw only | A: NOOP real frame |
| 21 | 1244 | 100 Hz accelerometer and gyroscope | yes, raw counts | A: NOOP real frame (firmware 50.40.1.0) |
| 22 | varies | research telemetry, six tagged layouts | label only (`researchTag`) | B: NOOP |
| 26 | 88 | compact optical burst, 25 samples | yes, raw only | A: NOOP real frames |
| 16, 17 | | WHOOP MG ECG | no: `{ unknown: true }` | not attempted |
| 24, 25 | | not known | no: `{ unknown: true }` | one unverified candidate layout (goose); OpenStrap says its WHOOP 5.0 decoder for them was never built |

Version 18 fields (inner offsets) [A for heart rate, intervals, baselines, skin temperature raw;
B for the rest: NOOP, LeonardSEO, OpenStrap]:

| Offset | Type | Field | In |
|---|---|---|---|
| 14 | u8 | heart rate, bpm | `sample.hr`, `extra.hrRaw` |
| 15 | u8 | number of intervals (0..4) | |
| 16 | 4 × u16 | R-R intervals, ms | `sample.rr`, `extra.rrRaw` |
| 25 | u8 | signal flags; bit 4 (0x10) = off wrist | `extra.signalFlags`, `extra.worn` |
| 28 | u8 | quality flags | `extra.hrQualityFlags` |
| 29 | u8 | second heart-rate estimate | `extra.hrAlt` |
| 33 | f32 | movement, g | `extra.dynamicAccelG` |
| 37, 41, 45 | f32 | gravity x, y, z, g | `sample.accel` |
| 49 | u16 | step counter (wraps) | `extra.stepCounter` |
| 51 | u16 | cadence-like | `extra.cadence` |
| 55 | u8 | activity: 0 still, 1 walking, 2 running | `extra.activity` |
| 61, 63 | i16 | two temperatures, tenths of a degree C | `extra.auxTempC` |
| 65 | u16 | skin temperature, hundredths of a degree C | `extra.skinTempC`, `extra.skinTempRaw` |
| 67, 69, 71 | u16 | status words | `extra.statusWords` |
| 73 | u8 | bits 4..5: 0 wake, 1 still, 2 sleep, 3 up | `extra.bandState` |
| 74 | u8 | SpO2 byte: a percentage or a status code, filled during sleep | `extra.spo2Raw`, `extra.spo2Candidate` (70..100 only) |
| 98, 99 | u8 | optical baselines; 0 and 0 = off wrist | `extra.opticalBaseline` |
| 100, 101 | u8 | optical amplitudes; 128 and 128 = no quality | `extra.opticalAmplitude` |

`worn` is false when the off-wrist bit is set **or** both baselines are zero: one real off-wrist
record had the bit clear and only the baselines dead [A: NOOP]. Heart rate is not changed by
`worn`. `bandState` is a motion and rest envelope, not sleep staging [B: LeonardSEO]. The SpO2
byte is written in 30 s windows about every 20 minutes during sleep [B: LeonardSEO]; it is a
candidate reading, not a validated one.

**WHOOP 4.0**

| Version | Frame bytes | Content | Decoded | Evidence |
|---|---|---|---|---|
| 12, 24 | 96, 104 | once-a-second summary | yes, gives a `BandSample` | A4: openwhoop, OpenStrap, atria, whoop4-ble vectors |
| 10 | 1928 | summary header + 100 Hz motion | yes | A4 for heart rate; B for motion scale |
| 25 | 84 | optical burst, 25 samples | yes, raw only | B: OpenStrap |
| 7, 9 | | older layouts | no: `{ unknown: true }` | |

Version 12 / 24 fields: heart rate u8 @17, interval count @18, intervals 4 × u16 ms @19, green
u16 @29, red/IR u16 @31, gravity f32 @36 / 40 / 44, skin contact u8 @51 (0 = off wrist), second
vector f32 @52 / 56 / 60, red u16 @64, IR u16 @66, skin temperature raw u16 @68, ambient @70, LED
drive @72 / 74, respiration raw @76, signal quality @78. Heart rate, intervals and gravity agree
across four sources [A4]; the names after offset 48 follow OpenStrap alone and are passed
through unscaled [B]. WHOOP 4.0 skin temperature has no published conversion.

Version 10: heart rate and intervals as above; 100 × i16 per axis, accelerometer @85 / 285 / 485,
gyroscope @688 / 888 / 1088, 4096 counts per g. Disagreement: openwhoop reads these words
big-endian at other offsets and divides by 1875, which gives about 2.2 g at rest on its own test
frames; the little-endian reading (OpenStrap, NOOP) gives 1.0 g and is used.

An unknown version, or a known one too short for its layout, comes back as
`{ unknown: true, version, length, why, header }` and never throws. Keep the raw frame.

### 4.5 Console text (type 50)

Event-shaped (`id` 2) with a text payload: the band narrating what it does, useful in a
diagnostics view [A: NOOP real frames]. The payload starts with one control byte (0x01) on every
frame seen; OpenStrap reads text from the first byte. `parseFrame` skips a leading control byte,
which covers both. Pieces split lines anywhere: join `ParsedConsole.text` in arrival order.

### 4.6 Standard Heart Rate Measurement (`hrs.ts`)

`0x2A37` per the Bluetooth Heart Rate Service: flags byte (bit 0: heart rate is u16; bits 1..2:
sensor contact; bit 3: energy expended u16 follows; bit 4: R-R intervals follow), then the
fields in that order [P: Bluetooth SIG Heart Rate Service 1.0].

R-R unit: the standard says 1/1024 s. A WHOOP 5.0 sends milliseconds there instead: two
projects first applied the standard, then measured hours of data against wall-clock time
(sum of intervals / elapsed time = 0.999 read as ms, 0.976 read as 1/1024 s) and corrected
[A: LeonardSEO, NOOP]. Use `hrsRrUnit(generation)`: `'ms'` for `'whoop5'`, `'1/1024s'` for
everything else. For a WHOOP 4.0 this is the standard's unit, not a measured fact [C].

### 4.7 Gates

Applied by the decoders; what was refused is listed in `rejected` on each result.

| Value | Accepted | Otherwise | From |
|---|---|---|---|
| Timestamp | 1 700 000 000 (2023-11-14) up to 2100, and no more than 48 h ahead of `nowUnix` when given | no `BandSample`; `time.plausible` false | OpenStrap window, NOOP future skew |
| Heart rate | 25..230 bpm | 0 (also the band's own "no reading") | OpenStrap |
| R-R interval | 200..2500 ms, at most 4 per record | dropped; a count above 4 gives none | OpenStrap |
| Gravity component | finite, within ±16 g | no `accel` | Ember |
| WHOOP 5.0 skin temperature | 5..45 °C | `skinTempC` absent, raw kept | NOOP |

Not applied here, on purpose: tanarchytan drops an interval of exactly 500 ms when heart rate is
under 100 as a filler value. That is an analysis rule; the decoder passes the interval through
and analytics can decide.

## 5. Procedures

GATT operations in a browser must run one at a time: queue every write and every
`startNotifications()` and await each before the next [P]. Attach the
`characteristicvaluechanged` listener before calling `startNotifications()` [P].

### 5.1 Connect, WHOOP 5.0 / MG

1. `navigator.bluetooth.requestDevice(requestDeviceOptions())` from a tap [P], then `device.gatt.connect()`.
2. `getPrimaryService(PROFILES.whoop5.serviceUuid)`. If it rejects, try WHOOP 4.0 (5.2), else use the standard services only.
3. Get the five characteristics. Make one `Deframer('whoop5', { partialTimeoutMs })` per notify characteristic.
4. `startNotifications()` on `commandResponse`, `events`, `data`, then `diagnostics` (ignore a
   failure on the last). On a link that is not encrypted these calls, or the write in step 5,
   fail with a security error [A: mihirsavadi "Insufficient Authentication"]. That is the
   bonding wall of section 6.2, not a bug.
5. Write `hello('whoop5').bytes` to `commandWrite` **with response**. This write is what makes
   the operating system encrypt the link, reusing an existing bond or starting a pairing
   [A: NOOP]. If the band will not bond, the write fails or the band closes the link a few
   seconds later [B: NOOP].
6. After the write is acknowledged, call `startNotifications()` again on the notify
   characteristics [A: NOOP: subscriptions made before the bond are refused or dead].
7. Expect a COMMAND_RESPONSE for opcode 145, origin seq 1, on `commandResponse` (possibly
   PENDING first). `parsed.hello` gives serial, firmware, battery, band clock, wrist state.
8. Write `setClock('whoop5', seq, Date.now())`, then `getClock('whoop5', seq)`; check the reply
   is within a few seconds of the phone. Do this before any history request (3.4).
9. Optional: `getDataRange` (wait for the second, SUCCESS reply), `getBatteryLevel`.
10. Run this sequence **once per connection**. Re-sending hello or the clock while history is
    streaming stopped the stream [A4: NOOP found this on a WHOOP 4.0; assume the same here].

Then: live heart rate (5.6) and / or history (5.3). NOOP waits about 1.5 s after the clock and
data-range round trip before asking for history [A].

### 5.2 Connect, WHOOP 4.0

1. As 5.1 steps 1 to 4 with the WHOOP 4.0 profile.
2. First write, with response: any allowed command; NOOP uses `getBatteryLevel` as the write
   that proves the bond [A4: NOOP]. The official app's own sequence, 120 ms apart, seq 0 to 4,
   is GET_HELLO_HARVARD, GET_ADVERTISING_NAME_HARVARD, GET_DATA_RANGE, GET_ALARM_TIME,
   SEND_HISTORICAL_DATA [A4: OpenStrap/research HCI capture; GET_ALARM_TIME is not on the allowlist and is not needed].
3. `hello('whoop4', seq)`, `getAdvertisingName`, `reportVersion`. A WHOOP 4.0 serves history
   even without the hello [A4: NOOP]; it is sent to mirror the official app and to read the band clock.
4. `setClock('whoop4', seq, Date.now())`; to cover both firmware families also send it with
   `{ whoop4Form: 'short' }`, then `getClock` in both forms (3.4). If the band's clock is from
   1970/71 and will not take a new one, keep `clockOffsetFor(reply, now)` and decode with it.
5. `getDataRange`, then history as in 5.3 about 1.5 s later.

A WHOOP 4.0 that is streaming raw type-43 packets (left on by another app) loses air time to
them; the command that stops it (SEND_R10_R11_REALTIME with body `00`) is deliberately not on
the allowlist because the same opcode starts the flood [A4: NOOP]. A WHOOP 4.0 stops writing
records when it is off the wrist [A4: NOOP].

### 5.3 History download (both generations)

The band keeps history in a ring of flash pages and hands it out oldest first, starting at its
trim position. It sends one batch, waits for the acknowledgement, trims, sends the next.

1. Write `startHistory(generation, seq)` with response. A COMMAND_RESPONSE for opcode 22
   follows on `commandResponse` [B]; do not wait on it, the stream is the confirmation.
2. On `data`: METADATA **HISTORY_START**. Open a batch: clear the batch buffer and the problem flags.
3. On `data`: **HISTORICAL_DATA (47)** frames, about 56 per batch on a WHOOP 5.0 in normal
   recording [A: LeonardSEO: 1 778 209 records in 31 833 batches]. EVENT (48), CONSOLE_LOGS (50)
   and type 52 frames can be mixed in [A: NOOP]. Append every frame's `bytes` to the batch buffer.
4. On `data`: METADATA **HISTORY_END** with `token`, `trimPage`, `packetCount`.
5. Decide whether the batch may be acknowledged. All must hold:
   - the connection that received this end is still the current one (never write a token from an earlier connection) [B: OpenStrap/edge];
   - no `crc32` problem with `type: 47` and no `timeout` problem since the HISTORY_START (a record was lost: do not acknowledge, the band will send the batch again);
   - `end.tokenProblem` is null (5.4);
   - the batch's raw frames are **durably stored** (the IndexedDB transaction has completed, not merely been started) [A: NOOP, OpenStrap/edge, mihirsavadi all hold the acknowledgement until storage succeeded].
6. Write `ackHistory(generation, seq, end)` with response. An END with zero records is
   acknowledged like any other [A: NOOP]. From here the band may discard everything up to `trimPage`.
7. The band sends the next HISTORY_START. Repeat from 2.
8. Finish on any of the endings in 5.4.

What the band does with acknowledged data: it moves its trim position to the token's page and
never serves those records again, to this app or to the official one. The pages stay on flash
until the ring overwrites them, but no known safe command reads them back [A: LeonardSEO]. So
**the first client to acknowledge a record is the only one that ever gets it**, and the raw
frames Ember stored are the only copy. Keep them exportable.

Things to do while downloading:

- Drop repeats: after an interrupted transfer the band re-sends everything after the last
  acknowledged batch [A: NOOP]. Key on `(record.header.index, record.header.time.unixRaw)`.
- Compare the number of frames of all types received since HISTORY_START with `packetCount`.
  Fewer means something was lost. OpenStrap/edge refuses the acknowledgement once for a
  shortfall, then accepts, because refusing forever stalled its sync [B]. Treat it as a diagnostic.
- Store raw frames whether or not they decode (`unknown: true` records included).
- Do not send hello, clock or any other command during the transfer except the acknowledgements
  (and `abortHistory` if the person cancels) [A4: NOOP].

### 5.4 How a transfer ends

| What arrives | Meaning | Action |
|---|---|---|
| METADATA HISTORY_COMPLETE (3) | Nothing left. On a WHOOP 5.0 it can come while up to about 6 pages are still unsent [B: NOOP]. | Stop. No acknowledgement. |
| HISTORY_END whose `tokenProblem` is not null: trim word `0xFFFFFFFF` | The band's "no valid page" marker. After a transfer that delivered data it means caught up; on the first batch of a session it means the band holds no history (clock or charge state) [A: NOOP]. | Keep what arrived. **Do not acknowledge.** Stop. |
| Nothing for 60 s | The band went quiet. Common on a deep backlog: a WHOOP 5.0 often ends a session this way instead of sending COMPLETE [A: NOOP]. | End the session without acknowledging the open batch; it will be sent again. |
| Link lost | | Same; `Deframer.reset()`; reconnect and start again from 5.1. |

Source disagreement on the second row: NOOP acknowledges an END with trim `0xFFFFFFFF` like any
other. This module refuses to build that acknowledgement (`ackHistory` throws,
`endTokenProblem`), because nothing shows what the band does with an acknowledged marker and
there is no real page to release. The cost is that a band which sent records in that same batch
will send them again next time; the repeat filter absorbs that. See open question 7.

After a quiet ending in which the trim page advanced, ask again at once with `startHistory`
while `pagesBehind` is still large; stop when a session does not advance the trim page
[A: NOOP's auto-continue]. Otherwise NOOP repeats the download every 15 minutes while connected,
and the official app every 10 minutes with a GET_DATA_RANGE before each [A: NOOP, LeonardSEO].

### 5.5 Timeouts and retries

| Situation | Value | From |
|---|---|---|
| Idle watchdog during a transfer, re-armed by every frame of type 47, 48, 49, 50, 56 | 60 s (20 s cut sessions short) | A: NOOP |
| Band re-sends an unacknowledged HISTORY_END | about every 2.5 s; ignore repeats of a token already being stored | B: OpenStrap/edge (generation not stated) |
| Acknowledgement write fails | retry up to 3 attempts, 200 / 400 / 600 ms apart, then drop the link and reconnect | B: OpenStrap/edge |
| Wait before the first SEND_HISTORICAL_DATA | about 1.5 s after the clock and data-range exchange | A: NOOP |
| Reply to an ordinary command | no source gives a figure; allow 5 s, then treat as unanswered | C: Ember |
| GET_DATA_RANGE | PENDING first, the answer after; allow 10 s in total | A for the two-step reply; C for the figure |
| Keep-alive while connected | every 30 s (NOOP re-arms live heart rate and polls battery) | A: NOOP |
| Unfinished frame in the deframer | `partialTimeoutMs` of 2000 to 5000 | C: Ember |

A command that comes back FAILURE or UNSUPPORTED is not retried with the same bytes.

### 5.6 Live heart rate

Either write `setRealtimeHr(generation, seq, true)` and read type-40 packets on `data`
(needs the encrypted link), or subscribe to the standard `0x2A37` (no bond; may be silent, see
3.9). Write `setRealtimeHr(…, false)` before disconnecting.

### 5.7 Throughput and how long a download takes

Measured, WHOOP 5.0, native Bluetooth on a Mac [A: LeonardSEO]:

- The band writes about 245 pages an hour in normal recording (one 4096-byte page every 14 s or
  so), and about one version-18 record per second.
- A download runs at 120 to 133 times real time: a night in 3 to 4 minutes, 20 days in one run.

Derived [C, arithmetic on the above]:

| Backlog | Time at 120× to 133× |
|---|---|
| 1 day | 11 to 12 minutes |
| 3 days | 32 to 36 minutes |
| 7 days | 76 to 84 minutes |
| 21 days (a full ring) | 3.8 to 4.2 hours |

Data volume: version-18 frames alone are 124 B × 86 400 = 10.7 MB a day; the page rate puts the
upper bound at 245 × 4096 B × 24 = 24 MB a day. At 120× that is 15 to 35 kB/s, about two batches
and two acknowledgement writes per second.

**None of this is measured in a browser.** Web Bluetooth adds a JavaScript event per
notification and gives no control over MTU or connection interval; expect the same order of
magnitude on Android Chrome and treat any iPhone figure as unknown [C]. The person has to keep
the page open and the phone near the band for the whole transfer; a transfer cut short loses
nothing (5.3) and resumes from the last acknowledged batch.

WHOOP 4.0: NOOP describes sessions of about a minute each, oldest first, needing many sessions
for a deep backlog [A4]; no rate was measured in the sources read.

## 6. Operational notes

### 6.1 One connection at a time

The band accepts one connection and stops advertising while it has one [A: mihirsavadi]. If the
official WHOOP app is running on any phone nearby, even in the background, it holds the band
and the device picker shows nothing. The person has to quit the official app completely (or
switch Bluetooth off on the phone that runs it) [A: NOOP, mihirsavadi]. Staying out of the
official app also avoids firmware updates, which arrive through it (6.4).

### 6.2 Bonding and the encrypted link

- The custom service refuses subscriptions and writes from a central that has no bond with the
  band: GATT "Insufficient Authentication" [A: mihirsavadi, firmware 50.43.2.0]. The standard
  services stay open.
- A WHOOP 5.0 holds a single bond [A: NOOP]. It answers a pairing request with "Pairing Not
  Supported" unless it is in pairing mode [A: an HCI capture reported by NOOP].
- Pairing mode on a WHOOP 5.0 / MG: with the official app closed, tap the band firmly and
  repeatedly on the sensor side until the LEDs flash blue; it can take a couple of attempts
  [A: NOOP's instructions; another line in the same project says "hold" instead of "tap"].
- Web Bluetooth has no pairing call [P]. The page can only attempt the hello write and let the
  operating system pair if it chooses to:
  - Android Chrome and macOS Chrome normally start pairing when a write is refused for
    authentication [P; C for this band].
  - Chrome on Windows does not, and pairing the band in Windows settings failed for
    mihirsavadi [A: mihirsavadi].
  - A phone that the official app already bonded keeps that bond at operating-system level;
    another app on the same phone inherits it and needs no new pairing [A: mihirsavadi, native
    Android app]. Whether a browser on that phone inherits it too is untested [C].
- "Forget this device" in the phone's Bluetooth settings deletes the phone's half of the bond.
  It is the fix when a stale or half-made bond blocks pairing (then: forget, pairing mode,
  connect) [A: NOOP]. It is the wrong move when the plan is to reuse the bond the official app
  made on that same phone.
- A firmware update can reset the pairing; the same steps restore it [A: NOOP].
- WHOOP 4.0: the first confirmed write bonds without ceremony ("just works") in the clients
  studied [A4: NOOP, whoomp over Web Bluetooth].

### 6.3 iPhone

Safari on iOS has no Web Bluetooth of its own [P]. Two things provide the standard API there: a
Safari web extension (beacio) that adds `navigator.bluetooth` to a normal HTTPS Safari tab on
iOS 18 and later, and browser apps with their own implementation over CoreBluetooth (Bluefy and
similar) [P: the extension's SDK documentation; nothing here has been tried on the owner's phone].

- The extension does not load in a page opened from the Home Screen as a web app, in a Private
  Browsing tab, or in another iPhone browser, and it has to be allowed for the site. A site that
  was not allowed fails the device request with a NotFoundError whose text is "User has not
  enabled Web Bluetooth for this origin."; `transport.ts` tells these cases apart
  (`detectSupport`, `mapGattError`) and the Band screen gives the steps for each [P].
- iOS suspends a page that is in the background. The extension buffers notifications per tab and
  delivers them in order when the page resumes, so timers must not count the time the page was
  suspended (`patientTimeout` in `client.ts`), and a history download needs the page open and
  the screen on (`useBand.ts` holds a screen wake lock while one runs) [P].
- If the browser shares the operating system's bond with the official app, the band may need no
  new pairing (6.2); this is the first thing to find out on the owner's phone (open question 2).

### 6.4 Lapsed membership and firmware

- **The largest risk to the whole feature.** OpenStrap's readme (checked by them on
  2026-11-09) collects reports that WHOOP 5.0 firmware **50.43.1.0** connects and answers
  commands but sends neither history nor live heart rate until the official app has installed a
  WHOOP-signed, device-bound membership token (ES256; one reporter's token ran about 45 days),
  that on **50.43.2.0** one person's history stopped while live heart rate kept working (cause
  not established), and that **50.42.1.0** already has certificate commands and a 45-day
  counter. What happens when a token expires or a membership ends is unverified, and nobody
  outside WHOOP can make a token [B / C: OpenStrap/edge readme, community reports].
- Against that: LeonardSEO's band serves history on 50.43.2.0 and 50.44.1.0, and mihirsavadi's
  serves live data on 50.43.2.0 [A]; both owners appear to be active members. NOOP states it
  works on the new firmware and that what people hit after an update was a pairing reset [A: NOOP].
- So for a band with a **lapsed** membership on current firmware, whether it hands out data is
  **unknown**. The commands involved (certificate transfer 155 to 159, LOCK_DEVICE) are on
  `DO_NOT_SEND`.
- 50.43.1.0 was reaching people by 2026-10-19; updates are installed by the official app
  [B: OpenStrap/edge readme]. Not opening the official app keeps the band on the firmware it has.
- Whether the band keeps recording without a membership: nothing in the sources says it stops;
  recording is done by the band on its own and the app is only a reader [C]. `getDataRange` on
  the owner's band answers it directly: `newestUnix` close to now means it is recording.

### 6.5 How much the band holds

- WHOOP 5.0: a ring of 131 072 pages of 4096 bytes (512 MiB). At about 245 pages an hour that
  is 535 hours, a little over **22 days** [A: LeonardSEO for the numbers; arithmetic].
- When the ring is full the newest data overwrites the oldest [B: LeonardSEO describes a ring
  with a wrap count; no source shows the band stopping instead].
- With raw capture switched on the band writes about 3600 pages an hour and holds about a day
  and a half [A: LeonardSEO]. That is why TOGGLE_PERSISTENT_R20 / R21 are on `DO_NOT_SEND`.
- WHOOP 4.0 capacity: not established in the sources read.
- A band that has been in a drawer since the membership lapsed, uncharged, has an empty battery
  and probably a lost clock: charge it, connect, set the clock (5.1 step 8) and expect old
  records, if any, to carry implausible times.

### 6.6 Privacy

A hello reply holds the serial number and device key material; the advertised name holds the
serial. `describeFrame` never prints them. Do not log `ParsedResponse.body` for opcodes 35 and 145.

## 7. Where sources disagreed, and what this module does

| Topic | Readings | Chosen | Section |
|---|---|---|---|
| WHOOP 5.0 clock opcodes | 10 / 11 (NOOP, LeonardSEO, real band) vs 146 / 147 (app table) | 10 / 11 default, 146 / 147 as `variant: 'new'` | 3.4 |
| SET_CLOCK tail | zeros (real bands) vs u16 sub-seconds (one description) | zeros | 3.4 |
| WHOOP 4.0 clock frame shape | padded (official app capture, firmware 41.17.x) vs unpadded (newer firmware, NOOP) | padded default, `whoop4Form: 'short'` offered | 3.4 |
| History acknowledgement | verbatim 8-byte token (NOOP, openwhoop, OpenStrap) vs trim page + zeros (whoof, whoomp) | verbatim | 3.7 |
| END with trim `0xFFFFFFFF` | acknowledge (NOOP) vs not | not acknowledged | 5.4 |
| Event id width, battery number width | u16 / u32 (OpenStrap) vs u8 / u16 (app-derived schema) | narrow; identical on all real frames | 4.1 |
| Console text start | after a control byte (real frames) vs first byte (OpenStrap) | skip a leading control byte | 4.5 |
| WHOOP 4.0 motion words | big-endian / 1875 (openwhoop) vs little-endian / 4096 (OpenStrap, NOOP) | little-endian / 4096 | 4.4 |
| WHOOP 5.0 battery reply | whole percent (one real reply) vs tenths (WHOOP 4.0 habit) | whole percent | 3.5 |
| R-R unit on WHOOP 5.0 | 1/1024 s (standard, first readings) vs ms (measured) | ms | 4.6 |
| `0x2A37` without a bond | silent until enabled (mihirsavadi) vs works (NOOP) | handle both | 3.9 |
| Standard broadcast toggle on WHOOP 5.0 | listed vs never demonstrated | allowed, flagged persistent | 3.9 |
| WHOOP 5.0 versions 24 / 25 | one candidate layout (goose) vs "never built" (OpenStrap) | returned as unknown | 4.4 |
| Subscribe order | responses, events, data (NOOP) vs data, responses, events (whoof) | NOOP's | 1.1 |
| Filler R-R of 500 ms | drop (tanarchytan) vs keep | kept; left to analytics | 4.7 |

## 8. Open questions, by risk

Each has the cheapest experiment the owner can run with the band and a diagnostics screen.

1. **Does a WHOOP 5.0 with a lapsed membership on its current firmware hand out data at all?**
   (6.4) Experiment: connect, read the firmware from the hello reply, turn live heart rate on
   for 30 s, then ask for history once. Record: firmware string, whether type-40 packets
   arrive, whether HISTORY_START and type-47 frames arrive, any CONSOLE_LOGS text. Before that,
   do not open the official app (it may update the firmware).
2. **Can a browser on the owner's phone get the encrypted link?** (6.2, 6.3) Experiment: with
   the official app quit, connect and write the hello. Success is a COMMAND_RESPONSE for opcode
   145. On a security error: try once more after putting the band in pairing mode; note exactly
   which call failed and with what message.
3. **Does the band still hold history, and is it still recording?** Experiment: `getDataRange`;
   `pagesBehind`, `oldestUnix`, `newestUnix` answer it. Reading does not change anything.
4. **Is acknowledging safe to do before the person has decided to leave the official app for
   good?** It is irreversible (5.3). Experiment: none needed; offer a "download without
   acknowledging" dry run first (receive one batch, store it, send `abortHistory` instead of the
   acknowledgement) and compare the decoded heart rate with what the person remembers.
5. **Clock opcodes on the owner's firmware.** Experiment: `getClock` with both variants; note
   which answers and with which result code.
6. **WHOOP 5.0 battery reply unit.** Experiment: compare `getBatteryLevel`'s `raw` with the
   hello reply's `batteryPercent` and the standard `0x2A19` in the same minute.
7. **What follows an unacknowledged END with trim `0xFFFFFFFF`.** Experiment: when one arrives,
   log what the band sends in the next 60 s (COMPLETE, a repeat every 2.5 s, or silence).
8. **Browser throughput.** Experiment: time one hour of backlog and count frames; compare with 5.7.
9. **`packetCount` meaning on WHOOP 5.0.** Experiment: log it beside the number of frames of
   each type received in the batch, for ten batches.
10. **Standard broadcast toggle on a WHOOP 5.0** (3.9). Experiment: only if the person wants
    `0x2A37` and it is silent: send `setHrBroadcast(…, true)`, watch for event 24 and for notifications.
11. **WHOOP 4.0 data-range layout and capacity.** Only with a WHOOP 4.0: log the raw body of a
    GET_DATA_RANGE reply.
12. **WHOOP 5.0 versions 16, 17, 24, 25.** Count the `unknown` records by version and length
    during a normal download; their raw frames are kept, so a later decoder can read them.

## 9. Sources

Read only; none of their code was run or copied. Byte layouts, numbers and checksums are facts;
the implementation and the test generator (`testdata/generate.py`) are written independently.

| Repository | Licence | Used for | Frames in `testdata/` |
|---|---|---|---|
| ryanbr/noop ("NOOP") | PolyForm Noncommercial | WHOOP 5.0 and 4.0 handshake, history flow, real WHOOP 5.0 frames in its tests, timings | none (only when the external test is pointed at the research files) |
| LeonardSEO/wearable5.0 | MIT | WHOOP 5.0 corpus statistics, data range, ring size, throughput, R-R unit, event schema | 15 synthetic fixtures (its three fixtures that originate in NOOP are left out) |
| OpenStrap/protocol, /edge, /analytics | AGPL-3.0 | enums, gates, hello map, acknowledgement policy, firmware reports | none |
| OpenStrap/research | MIT | WHOOP 4.0 official-app connect capture | yes, cited per frame |
| adidshaft/atria | MIT / Apache-2.0 | WHOOP 4.0 captures, acknowledged SET_CLOCK | yes, cited per frame |
| andyguzmaneth/whoop4-ble | MIT | WHOOP 4.0 frames | yes, cited per frame |
| mihirsavadi/whoop-ble | none stated | bonding wall, Web Bluetooth attempt, live results on firmware 50.43.2.0 | none |
| jonahgeorge/whoomp and forks | none stated | WHOOP 4.0 over Web Bluetooth, enums | none |
| openwhoop (several forks) and bWanShiTong's write-up ("blog") | none stated | WHOOP 4.0 captures of the official app, record layouts | none |
| b-nnett/goose and forks | none stated | WHOOP 5.0 hello frame, candidate layouts | none |
| JakeP2400/whoof | MIT | alternative WHOOP 5.0 client (untested on hardware) | none |
| tanarchytan/whoop-rs | none stated | analysis rules | none |
| WebBluetoothCG/registries | W3C | GATT blocklist | none |

Vectors that may not be committed are still used: `external.test.ts` runs every research frame
(60 WHOOP 5.0, 175 WHOOP 4.0) through the envelope, the deframer and the decoders when
`EMBER_BAND_VECTORS` points at the research directory, and is skipped otherwise. No frame
captured from a real WHOOP 5.0 is under a licence that allows committing it, so the committed
WHOOP 5.0 vectors are built from the layouts above; agreement with real WHOOP 5.0 captures is
shown only by that external run.
