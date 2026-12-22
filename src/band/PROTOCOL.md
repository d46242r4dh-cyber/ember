# WHOOP band protocol, as implemented in `src/band`

This file is the reference for the connection and sync code. It describes what the pure
protocol core in this folder builds and decodes, and the order in which a client has to talk
to the band. Until December 2026 everything here came from reading other people's projects.
Since then one log of Ember talking to a real WHOOP 5.0 (the "owner log", section 0) has
confirmed some statements and corrected others. Read the evidence tags before trusting a line.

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

**[A: owner log]** is the diagnostics log Ember exported on the owner's iPhone (Safari with the
beacio extension) during one evening in December 2026, with the band's own console text that
came back inside its downloads. One WHOOP 5.0 on firmware 50.41.1.0, several Ember tabs open at
once. The log holds health data and identifiers, so it stays private and is not in the
repository: this file quotes only counts and durations from it, never frames, times of day,
identifiers or readings. Tests reproduce its timing with synthetic frames (`dump.test.ts`).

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
| `diagnostics` (…0007) | Firmware crash and diagnostic chunks | Not decoded, not stored, contents never logged (6.6). A failed subscription here must not abort the connection [B: NOOP]. |

**Route by packet type, never by characteristic.** [A: NOOP routes this way; the band has been
seen sending events on the data characteristic.] Use one `Deframer` per notify characteristic:
a frame never continues on another characteristic [B: all clients reassemble per characteristic].

Subscribe order: `commandResponse`, `events`, `data`, `diagnostics`
(`notifyCharacteristics(generation)`). Ember subscribes all of them before the hello write and
again after the hello write has been acknowledged. On the owner's band, through beacio on an
iPhone, no subscription was refused and every characteristic delivered [A: owner log].
Sources differ on the first round: NOOP's current source does not subscribe the WHOOP 5.0 / MG
characteristics before the hello at all, because on a link that is not yet encrypted the band
refuses them and, in one owner's report, that wedged the bond; it subscribes once the hello
write is confirmed [A: NOOP]. goose and LeonardSEO subscribe first, then write the hello [A].
whoof subscribes data, responses, events [B: whoof, untested on a WHOOP 5.0]. The order
within a round is not known to matter [C].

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
  The band-side counter is one sequence for every client on the link, so gaps in it show which
  replies a page missed [A: owner log]. Two pages that both send commands can pick the same seq
  and take each other's replies; Ember lets one page at a time use the band (6.1).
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
| 19 | RUN_HAPTIC_PATTERN_MAVERICK | 5.0 | exactly `01 2F 98 00 00 00 00 00 00 00 00 00` | session (one short buzz) | `testBuzz` (3.11) |
| 20 | ABORT_HISTORICAL_TRANSMITS | both | `00` | session | `abortHistory` |
| 22 | SEND_HISTORICAL_DATA | both | `00` | session | `startHistory` |
| 23 | HISTORICAL_DATA_RESULT | both | `01` + 8-byte token | persistent | `ackHistory` |
| 26 | GET_BATTERY_LEVEL | both | `00` | read | `getBatteryLevel` |
| 34 | GET_DATA_RANGE | both | `00` | read | `getDataRange` |
| 35 | GET_HELLO_HARVARD | 4.0 | `00` | read | `hello` |
| 66 | SET_ALARM_TIME | 5.0 | exactly the 21-byte record `04 01 [u32 unix seconds] 00 00 2F 98 00 00 00 00 00 00 00 00 07 [78 or 1E] 00` | persistent (alarm slot 1) | `armAlarm` (3.11) |
| 67 | GET_ALARM_TIME | 5.0 | exactly `04 01` | read | `readAlarm` (3.11) |
| 69 | DISABLE_ALARM | 5.0 | exactly `02 01` | persistent (clears slot 1) | `clearAlarm` (3.11) |
| 76 | GET_ADVERTISING_NAME_HARVARD | 4.0 | `00` | read | `getAdvertisingName` (WHOOP 4.0 only) |
| 145 | GET_HELLO | 5.0 | `01` | read | `hello` |
| 146 | SET_CLOCK_NEW | 5.0 | `01` + `[u32 seconds][u16 sub-seconds]` | persistent | `setClock(…, { variant: 'new' })` |
| 147 | GET_CLOCK_NEW | 5.0 | `01` | read | `getClock(…, { variant: 'new' })` |

`DO_NOT_SEND` names the commands that exist and must never be written, with the reason:
firmware load and install (both generations' sets), reboot and power cycle, FORCE_TRIM (the
official "erase device" and pointer reset), SET_READ_POINTER, FORGET_BONDS, ship mode, sensor
and gauge calibration, stored settings (TOGGLE_GENERIC_HR_PROFILE and SET_FF_VALUE included),
renaming, the alarm and haptic commands other than the four WHOOP 5.0 rows above (3.11 lists
each with its reason), the permanent raw-data toggles, certificate and lock commands, raw
sensor floods, ENTER_HIGH_FREQ_SYNC (after which one project saw history stop arriving
[A: NOOP]), and GET_ADVERTISING_NAME (141) on a WHOOP 5.0. An entry can name the generations it
applies to: SET_ALARM_TIME, DISABLE_ALARM and opcode 19 are refused on a WHOOP 4.0 only, because
on a WHOOP 5.0 they are on the allowlist in one exact shape. No source publishes an opcode for
ship mode (only events 37 to 39 show the state exists), so that row has `cmd: null`; it is
unreachable because every opcode off the allowlist is refused.

`assertSafeFrame`, which every write of the client passes, decodes the frame and checks it
again: a command on `DO_NOT_SEND` for the band's generation, an opcode off the allowlist, or a
body that is not exactly the listed shape (followed by at most three zero bytes of padding) is
refused there too (Ember tests: `commands.test.ts`).

Taken off the allowlist in December 2026 (Ember tests: `commands.test.ts`, "refuses
GET_ADVERTISING_NAME on a WHOOP 5.0 and TOGGLE_GENERIC_HR_PROFILE everywhere"):

- **141 GET_ADVERTISING_NAME, WHOOP 5.0, any body.** A WHOOP 5.0 project notes that body `01`
  reboots the band and body `00` is refused with "unsupported revision" [B: brennenawana/openwhoop,
  a note in its WHOOP 5.0 command code; no other source shows a safe body]. A reboot during a
  transfer is exactly what this module must never cause, and Ember does not need the name: the
  device picker shows it. `getAdvertisingName` builds only the WHOOP 4.0 command (76); for a
  WHOOP 5.0 it throws `CommandRefusedError`.
- **14 TOGGLE_GENERIC_HR_PROFILE, both generations.** It changes a setting the band keeps
  (3.9), and the safety rules allow no command that changes stored settings. Ember reads the
  standard broadcast when the band sends it and never needs to switch it; the `setHrBroadcast`
  builder is gone.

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
On the owner's band the firmware, battery, clock, on-wrist and broadcast fields decoded to
plausible values [A: owner log, firmware 50.41.1.0]. The first hello after a reconnect once got
PENDING and no final reply within 5 s; the second attempt was answered at once [A: owner log],
so Ember tries the hello twice.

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
- **Sub-seconds count when comparing.** GET_CLOCK (11) is answered on firmware 50.41.1.0. With
  its sub-second word the owner's band clock was about 0.4 s ahead of the phone; comparing whole
  seconds only, Ember had logged it 0.3 s behind [A: owner log]. Ember compares
  `seconds + sub-seconds / 32768` with the phone and sets the clock only when they differ by
  more than 5 s (Ember tests).

### 3.5 Battery

- `GET_BATTERY_LEVEL (26)` body `00`. WHOOP 4.0 reply: u16, tenths of a percent [A4: whoomp,
  openwhoop]. WHOOP 5.0 reply: whole percent in the first byte; the one real reply available
  reads 47 on firmware 50.38.1.0 [A: NOOP], which as tenths would be 4.7 %. `BatteryReply.raw`
  keeps the number as sent. On the owner's band the reply's byte equalled the percentage that the
  hello and the standard battery service gave in the same minute [A: owner log, firmware
  50.41.1.0], which settles open question 6 for that firmware.
- The hello reply and BATTERY_LEVEL events (4.1) carry tenths of a percent on both generations.
- Standard battery service `0x2A19`: one byte, `parseBatteryLevel`.

### 3.6 Data range

`GET_DATA_RANGE (34)` body `00`. A WHOOP 5.0 first answers PENDING (2) with no body, then
SUCCESS with a 65-byte body [A: NOOP, real replies from several bands; LeonardSEO has 589]:

| Body offset | Field | `DataRangeReply` |
|---|---|---|
| 0 | revision (1) | `revision` |
| 1 | ring boundary (the band's console calls the same page "boundary") | |
| 5 | read page | `readPage` |
| 9 | write page (newest data) | `writePage` |
| 13 | trim page (oldest data a transfer will serve) | `trimPage` |
| 17 | wrap count | `wrapCount` |
| 21 | capacity in pages (131072 on every WHOOP 5.0 seen) | `capacityPages` |
| 33 | oldest clock, unix seconds | `oldestUnix` |
| 41 | clock of the trim page: the time of the first record the next transfer serves | |
| 49 | clock of the read page | |
| 57 | newest clock, unix seconds | `newestUnix` |

All u32. Backlog as the official app computes it: `write − trim`, wrapping through the capacity
(`pagesBehind`) [B: LeonardSEO, from the official app; the three real replies in the research
vectors give 494, 2 and 8 pages]. A page is 4096 bytes [A: LeonardSEO]. Clock words of 0 or
`0xFFFFFFFF` mean "no usable time" and come back as `undefined`. Whether a WHOOP 4.0 uses the
same layout is not established; the same sanity checks decide, and `dataRange` is `undefined`
when they fail [C].

On the owner's band every field above decoded plausibly, and offsets 1, 41 and 49 mean what the
table says; 37, 45, 53 and 61 look like the sub-second words of the clocks, 25 and 29 are not
known [A: owner log, three replies]. A batch left unacknowledged moves the read page but not the
trim page (read = trim + 1 after a dry run); after a reboot read = trim [A: owner log].

### 3.7 History commands

- `SEND_HISTORICAL_DATA (22)` body `00`: start or continue sending from the trim position
  [A: NOOP; A4: OpenStrap capture, blog]. HISTORY_START follows 0.05 to 0.12 s later [A: owner
  log, four transfers]. **A SUCCESS reply does not mean a transfer started**: while the band is
  still in an earlier transfer (5.4), a SEND gets the same SUCCESS reply and starts nothing; it
  neither restarts nor lengthens that transfer [A: owner log, three times]. After
  HISTORY_COMPLETE a new SEND starts at once [A: owner log].
- `HISTORICAL_DATA_RESULT (23)` body `01` + the 8-byte token of the HISTORY_END (4.2), copied
  unchanged [A: NOOP's acknowledgement frame for token `41b6010010000000` is reproduced byte for
  byte; A4: NOOP and OpenStrap do the same on WHOOP 4.0 bands]. `ackHistory(generation, seq, end)` takes the parsed end and copies
  `end.token`; it never rebuilds the token from numbers. Two projects (whoof, whoomp) send the
  trim page followed by zeros instead; that drops the second word and is not used [B].
- `ABORT_HISTORICAL_TRANSMITS (20)` body `00`: trims nothing [B: NOOP, OpenStrap]. It does
  **not** end the transfer: each time Ember sent it after a dry-run batch, the band still re-sent
  that batch's HISTORY_END four times and left the transfer only at its usual exit, 12.5 s after
  the first END [A: owner log, three times; the band's console logged the ABORT each time].
  Every one of those ABORTs reached the band 0.2 to 0.4 s after the END, when the batch had
  already been sent, so whether ABORT stops a batch that is still streaming is not shown [C].
  NOOP and OpenStrap describe it as stopping a running transfer [B]. Ember sends it after a dry
  run's batch, after a damaged batch, when saving fails and when the person cancels a download
  that has asked, and in every case then treats the band as busy (5.5).

### 3.8 Live heart rate

`TOGGLE_REALTIME_HR (3)` body `01` starts REALTIME_DATA (40) packets about once a second on the
data characteristic, `00` stops them [A: mihirsavadi, NOOP; A4: blog capture]. On the owner's
band live heart rate came both as type-40 packets and on the standard `0x2A37`, one packet a
second on each [A: owner log]. Ember switches it on once per connection and off before it
disconnects.

**Keep-alive.** NOOP's 30 s keep-alive re-sends the "on" only to a WHOOP 4.0. On a WHOOP 5.0 / MG
it sends the toggle once per connection after the hello, afterwards only when the wanted state
changes, and never while history is downloading [A: NOOP]. Every toggle costs flash and download
time: the owner's band wrote three console lines for each TOGGLE_REALTIME_HR, and those lines
came back inside later downloads (55 of the 89 frames of one batch, 144 of the 786 frames of one
download) [A: owner log]. Ember therefore re-sends the "on" at most every 60 s, and only while a
visible screen shows live heart rate (`useLiveWanted`), not while the standard broadcast has
delivered a beat in the last 10 s, and never while the band is busy with a history transfer
(5.5) [C: Ember].

### 3.9 Standard heart-rate broadcast

`TOGGLE_GENERIC_HR_PROFILE (14)` body `01` / `00` switches the standard `0x2A37` notifications
on or off; the band remembers it [A4: blog captures of the official app]. On a WHOOP 5.0 the
opcode is listed as supported but not demonstrated [B]. Sources disagree about the default:
mihirsavadi's WHOOP 5.0 (firmware 50.43.2.0) subscribes to `0x2A37` and stays silent until the
broadcast is enabled [A], NOOP says live heart rate over `0x2A37` works on an unbonded WHOOP 5.0
/ MG [A]. Both can be true if the setting differs between the two bands (the official app has a
"HR broadcast" switch). The hello reply's `hrBroadcast` says which state the band is in [B];
on the owner's WHOOP 5.0 it said "on" and `0x2A37` delivered beats [A: owner log, firmware
50.41.1.0]. Because the setting is persistent, the toggle is on `DO_NOT_SEND` (3.2): Ember reads
the broadcast when the band sends it and never changes it.

### 3.10 Advertising name

WHOOP 4.0 `GET_ADVERTISING_NAME_HARVARD (76)` body `00`. Reply body: `[0] revision, [1] length,
[2…] ASCII` [A4: OpenStrap capture]. The WHOOP 5.0 request, `GET_ADVERTISING_NAME (141)`, is
refused: body `01` is reported to reboot the band (3.2).

### 3.11 The band's own alarm (WHOOP 5.0 only)

**Policy.** The safety rules allow no command that changes a setting the band keeps (3.2). The
alarm is the one exception, made because the owner asked for it for their WHOOP 5.0 in
December 2026 ("will i be able to use the alarm setting on my whoop, can we add that"). That
request covers exactly this: storing the alarm record below in slot 1, reading it back,
clearing it, and one short test buzz when the person taps. It is not a yes for any other stored
setting. A second request, of 20 December 2026, after the owner felt the test buzz ("when the time
sets like 10am I want it to buzz 5 times on the band and only have it turn off once I tap the band
twice"), covers one change to that record: its duration byte, so the alarm keeps buzzing until a
double tap, 120 s at most (below). It is not a yes for RUN_ALARM, STOP_HAPTICS or another slot. A WHOOP 4.0 gets no alarm in this version: its alarm commands differ, opcode 19 is a
raw sensor stream there, and `setAlarm` says in a sentence that a WHOOP 4.0 is not supported.

**How sure this is** (independent checks of December 2026; where they and the first research
disagreed, the checks are followed).

| Statement | Grade |
|---|---|
| The 21-byte layout of the SET_ALARM_TIME record | Established under the two-source rule. One author states it comes from a capture of the official app (openwhoop, commit e53284c by the upstream author, 2026-03-08: "from pcapng"; the capture is not published). NOOP, OpenStrap, goose, LeonardSEO's static reading of the official Android app and the field list of the official iOS app (the symbol dump in tigercraft4/goose) give the same values. Ember's builder reproduces openwhoop's test frame byte for byte [B] |
| The band acknowledges it with result 1 and detail 1 | B: documented by NOOP, OpenStrap and goose; no source publishes a WHOOP 5.0 reply to SET_ALARM_TIME |
| The alarm goes off and wakes the wearer | C. One logged wake on an MG (WS50_r00, firmware 50.41.1.0, NOOP #864: event 57, then 60, ended by a double tap; the phone's state was not recorded; not repeated). One unlogged report on a WHOOP 5.0 (NOOP #2464). Nothing logged on a WG50, the owner's hardware, but one unlogged report from the owner (WG50, firmware 50.41.1.0, 19 December 2026): a test alarm Ember set a few minutes ahead buzzed, and a double tap stopped it. Afterwards the card showed the 120 s line, which it shows only when the last set did not fall back to 30 s, so the band took 120 s [owner report, not logged]. On a WHOOP 4.0, one record shape the band confirmed never went off [A4: OpenStrap], so an accepted alarm is no promise |
| DISABLE_ALARM `02 01` | A: a PacketLogger capture of the official iOS app talking to a real WHOOP 5.0 (tigercraft4/my-whoop, 2026-05-30) sends `02 01`; the band answers result 1 with body `02` |
| GET_ALARM_TIME `04 01` | B: OpenStrap, goose, NOOP's documentation, LeonardSEO, the official class fields. No WHOOP 5.0 reply is published, and the official app was not seen sending it to a WHOOP 5.0 |
| The test buzz (19) | A that `01 2F 98 00 00 00 00 00 00 00 00 00` buzzes a real WHOOP 5.0 [NOOP, hardware-confirmed]; its first reply, PENDING with body `01 01`, is captured [A: NOOP]. The final reply with detail 5 is documentation only [B: NOOP's alarm document; NOOP's changelog implies detail 1]. That repeat 0 gives exactly one pulse rests on one measurement by one group |
| Detail codes (1 valid, 2 / 3 / 4 pattern, repeat or duration out of range, 10 time not later than the band's clock, 11 bad slot, 12 last byte out of range) | B: NOOP's baseline for firmware 50.42.1.0 ("not device validated"), the OpenStrap and goose enums, the order of the official status names |
| A duration of 120 s (`78`) with overall repeat 7 | B: NOOP's alarm document ("When repeats equal 7, duration must be 30–120 inclusive") and eugenehp/whoop-rs (`HapticPattern`: "When `repeats` is 7 this must be 30–120 inclusive"); OpenStrap calls the byte the "max alarm duration in seconds". No capture shows any duration but 30 ("repeats 7 with duration 30 is the only combination any captured alarm body evidences", whoop-rs). So the band is asked for 120 first; if it answers detail 4 (duration out of range), the 30 s record is sent once, from the same tap |
| A double tap on the band ends a running alarm | C: the one logged wake (NOOP #864: event 57, then 60, ended by a double tap); event 100's cause 2 "double tap" [B: OpenStrap, goose, NOOP]. WHOOP's own help says a double tap stops its alarm, which otherwise stops after 30 s |

**Commands.** Built only by `armAlarm`, `readAlarm`, `clearAlarm` and `testBuzz`, each an
allowlist entry for `whoop5` alone that accepts one exact body (3.2) [Ember tests:
`commands.test.ts`, vectors computed independently and checked against the verification frames].

| Opcode | Body | Effect |
|---|---|---|
| 66 SET_ALARM_TIME | exactly 21 bytes, below, with one of two durations | stores the alarm in slot 1 |
| 67 GET_ALARM_TIME | exactly `04 01` | read |
| 69 DISABLE_ALARM | exactly `02 01` (slot 1) | clears slot 1; does not stop a vibration that is already running (a double tap on the band does) |
| 19 RUN_HAPTIC_PATTERN_MAVERICK | exactly `01 2F 98 00 00 00 00 00 00 00 00 00` | one short buzz, nothing stored |

| Offset in the 66 record | Field | Value |
|---|---|---|
| 0 | revision | `04` |
| 1 | alarm id | `01` only. Slot 0 is refused with detail 11 [B: OpenStrap, "verified by gen5 users"], and a stored slot-0 alarm could not be cancelled |
| 2 | u32 seconds | the absolute UTC unix second of the local wake instant. Local wall time sent as if it were UTC would go off hours early or late |
| 6 | u16 sub-seconds (1/32768 s) | `00 00` (captures made at UTC+1 and UTC+2 all carry zeros, so it is no time-zone field) |
| 8 | eight waveform effects | `2F 98 00 00 00 00 00 00` |
| 16 | u16 effect-loop control | `00 00` (not validated by the band, so never anything else) |
| 18 | overall repeat | `07` (with 7, the duration must be 30 to 120 s) |
| 19 | duration in seconds: the longest the alarm buzzes unless a double tap stops it | `78` (120) first; `1E` (30, the official app's record) only after the band refused 120 with detail 4 |
| 20 | type (the official name; NOOP calls it "crescendo") | `00` |

Example: a wake at 06:30 on 2026-12-20 at UTC-7 is 13:30:00Z, unix 1797773400, `58 D8 27 6B`;
with seq 0x20 the frame is `aa011c000001e381232042040158d8276b00002f980000000000000000077800d08d4c9f`
(120 s), or `aa011c000001e381232042040158d8276b00002f980000000000000000071e00f141ebac` (30 s).
The local time is turned into that instant by `nextWakeInstant` (`alarmtime.ts`): the next time
the phone's clock reads the wake time, at least 2 minutes and at most 26 hours ahead; on the
night the clocks go forward a skipped 02:30 lands at 03:30 new time, and on the night they go
back a repeated 01:30 is the first one still ahead [Ember tests: `alarmtime.test.ts`].

**Replies** (`parseFrame` fills `alarm` for 66, 67, 69 and 19 on a WHOOP 5.0, whatever the result).

| Command | Ember counts it as | Otherwise |
|---|---|---|
| 66 | accepted only when the result is SUCCESS, the body has at least 2 bytes and body[1] = 1. body[0] reads 3 or 4 depending on the source and is ignored. Detail 1 can also come with FAILURE, so both are checked | refused, with the detail in words; no reply at all is "unknown", never accepted |
| 67 | the band reports the alarm Ember sent only when the result is SUCCESS, the body has at least 6 bytes, body[0] = 4, body[1] = 1 and the u32 at body[2..5] is the time Ember sent | "Ember couldn't read the alarm back", with the raw bytes in the log. A reading of "no alarm" is never trusted: a failed read can look the same |
| 69 | cleared when the result is SUCCESS and body[0] = 2 | "not confirmed; it may still go off" |
| 19 | PENDING is interim (the waiter hears it, the result does not change); "played" only on a final SUCCESS with body[1] = 5 within 15 s | "sent, but the band didn't confirm the buzz" |

**Events** (4.1), on the events characteristic while connected, or inside the next download when
the band kept them: 56 alarm stored, 57 the band's alarm ran, 58 an alarm started by an app ran,
59 alarm cleared, 60 a haptic started, 100 a haptic ended with payload `[revision][cause]`
(0 expired, 1 error, 2 double tap, 255 undefined) [B: OpenStrap, goose, NOOP]. None of them
proves that the motor ran or that anyone woke. Event 56 can arrive tens of seconds late, and the
band sends events it already delivered again after a reconnect [B: OpenStrap], so Ember reports
"The band reported that its alarm ran at 6:30 AM." (the time as the phone writes it) only for an
event 57 stamped at or after the instant of an alarm it armed on that band (and at most an hour
later). Only a report of the alarm Ember armed last turns a 'once' alarm off; a late report of
the one before it is shown and changes nothing else, because the band still holds the newer one.
Every alarm reply and every alarm event is logged with its raw bytes.

**How the client sends them** (`setAlarm`, `clearAlarm`, `testBuzz` in `client.ts`):

- One write per request, never through the handshake's retry, never sent again and never
  queued for later. Each waits 10 s for its answer (15 s for the buzz); a timeout or a lost link
  is "unknown", never "accepted". The one exception: a SET refused with detail 4 (the 120 s
  duration out of range) is followed at once by the 30 s record, once, and the sentence says the
  band took the 30-second buzz. No other answer leads to a second SET.
- One alarm operation at a time, and only when the connection is ready in full mode, this tab
  owns the band, no download is running or waiting, the band is out of every transfer (this
  page's band-busy time, the board other tabs write, the handshake's wait) and no history frame
  has arrived for 5 s. Nothing is aborted to make room: during a download the answer is "Wait for
  the download to finish". While an alarm operation runs, a download waits for it, the live
  heart-rate keep-alive is skipped, and another alarm command is refused with a sentence.
- The clock gate: `setAlarm` arms, and `testBuzz` buzzes, only when the band's clock was read on
  this connection and agrees with the phone (left as it was, or set and read back). The time is
  never shifted to make up for a clock that is off: a later clock set would move a shifted
  alarm. The buzz's 10 minutes from an alarm are measured on the phone's clock, which says
  nothing about when a band with a wrong clock runs its alarm. The sentence says what this
  connection found: a clock that would not take the time, a phone clock too wrong to copy, or a
  clock not read. `clearAlarm` is never held back by it. An accepted SET is read back once with 67.
- `testBuzz` is called only from a tap, never at connect. It is refused within 10 minutes of an
  armed alarm (a running haptic can swallow a due alarm [B: NOOP]), below 20 % battery, when
  the battery is not known, and by the clock gate.
- Where a new connection would help while the band is still connected (listen-only mode, a
  refusal with detail 10, a clock or battery not read), the sentence says to open Advanced, tap
  Disconnect and connect again: the band screen shows no Reconnect button while connected.
- Outcomes: setAlarm 'confirmed' (accepted and read back), 'accepted', 'refused', 'unknown',
  'unsupported', 'blocked' (nothing sent); clearAlarm 'cleared' or 'not-confirmed'; testBuzz
  'played' or 'sent'. Screens branch on these and show the sentence as it is.

**Repeat.** The band's alarm is one-shot: a due alarm is cleared when it runs [B for WHOOP 5.0:
NOOP; A4: a WHOOP 4.0 read back no alarm after ringing]. A daily alarm therefore has to be armed
again from the phone, as NOOP does. The independent safety review advised against any automatic
re-arm or daily repeat [C: its recommendation]; this version offers 'daily' all the same, as a
product decision, and bounds it. The controller (`useBand.ts`) re-arms once per connection, in
the tab that has the band, only after the download of that connection has ended (or when none
started within 5 s), through the same single-write path, with a read-back. On a connection that
lasts past the alarm time (a phone left connected overnight), it re-arms once more for that
time: 10 minutes after it (the band runs its alarm for up to 2 minutes), after any download,
from a timer or when the page is in front again; never twice for the same alarm time on one
connection, however the first try ended [C: Ember tests]. Within 12 hours after the instant it
last armed it looks for the next day's, so the night the clocks go back (two 01:30s an hour
apart) rings once, and so does a morning after flying a few hours west; after flying up to 12
hours east the first morning in the new zone is armed. It leaves an alarm that is due within 2
minutes alone, because arming the next one would replace it. A failure leaves a short notice and
changes nothing else. A 'once' alarm turns off after its time and is never armed again. The
Every day switch changes the repeat of an alarm that is on, on the phone only: nothing is sent
for it (the band holds the next alarm already), and the re-arm sends nothing more on that
connection until the alarm time has passed. Set again (Change with nothing changed) sends the
same alarm once more from a tap, under the same rules. What the person asked for is kept on the
phone (kv `band:alarm`) with the band it was set on, and is never armed on another band.
The review suggested arming at most 24 hours ahead [C]; Ember allows 26, which the 12-hour rule
needs on the night the clocks go back.

**Hazards.**

- The official WHOOP app was captured sending DISABLE_ALARM to a real WHOOP 5.0, and once
  REBOOT_STRAP overnight [A: LeonardSEO and tigercraft4/my-whoop captures]; its strings say it
  disables the band's alarm when its own alarm record is off [C: a reading of the iOS symbol
  dump]. `ALARM_OFFICIAL_APP_HINT` says: "Opening the official WHOOP app may cancel this alarm."
- A reboot can reset the band's clock and lose the alarm [B]. Ember sends no reboot.
- A haptic that is running when the alarm comes due can cancel it [B: NOOP].
- Whether the alarm goes off with Safari closed and the phone away is not shown on a WHOOP 5.0;
  a WHOOP 4.0 did it once [A4: OpenStrap].
- A refused or unanswered SET can leave the earlier alarm in place, or not: updates are not
  atomic [B: NOOP].

**Never sent** (each on `DO_NOT_SEND` with this reason; Ember tests check every one on both generations).

| Command | Why |
|---|---|
| 68 RUN_ALARM | Plays the alarm now and deletes the alarm in slot 1 [B: NOOP]; no buzz on the gen5 OpenStrap tested; about 24 s that STOP does not end on a WHOOP 4.0 [A4: openvitals]. NOOP's own "buzz once" sends 19 and then 68, which would delete the person's alarm |
| 79 RUN_HAPTICS_PATTERN on a WHOOP 5.0 | A real MG answered UNSUPPORTED [A: NOOP]; on a WHOOP 4.0 one pattern buzzes until the band is tapped [B: OpenStrap] |
| 19 on a WHOOP 4.0 | There it is SET_R7_REALTIME_STREAM, a raw sensor stream, not a buzz [B: NOOP] |
| 73 / 74 smart-alarm haptic pattern | A stored pattern setting; UNSUPPORTED on WHOOP 5.0 / MG [B: NOOP]; not needed |
| 122 STOP_HAPTICS | Can race and swallow a buzz on gen5 [B: OpenStrap]; asynchronous [B: NOOP]; UNSUPPORTED on a WHOOP 4.0 [A4: openvitals] |
| 120 SET_FF_VALUE | A persistent write to the band's memory on gen5 [B: OpenStrap] |
| 66 in any other shape: another slot (0 included), revision, pattern, repeat, a duration but 120 or 30, type, sub-seconds, length, or the 20-byte spelling | Slot 0 is refused and could not be cancelled; the loop control is not validated by the band; a type other than 0 is not established. With Ember's padding the 20-byte spelling makes the same frame, but only one shape is listed |
| 69 `02 FF` (all slots) or `01` | `02 FF` rests on one static reading of the Android app, with no reply ever logged, and NOOP notes that an all-slots clear can clear some slots and still answer FAILURE. `01` leaves a WHOOP 5.0 armed [B: OpenStrap] |
| 67 `01` | The bare form, which a WHOOP 5.0 refuses as an unsupported revision [B: OpenStrap] |
| 66, 67, 69 on a WHOOP 4.0 | Not offered in this version |
| Any alarm command during a history transfer | Commands during a transfer stopped the stream [A4: NOOP]; goose and OpenStrap also settle history first |

## 4. What the band sends

### 4.1 Events (type 48)

`[48][seq][event id u8][byte 3][unix u32 @4][sub-seconds u16 @8][payload length u16 @10][payload @12]`
[A: NOOP real frames for ids 3, 14, 123; A4: OpenStrap].

Ids worth handling (`EventId`, `eventName`): 3 BATTERY_LEVEL, 7 CHARGING_ON, 8 CHARGING_OFF,
9 WRIST_ON, 10 WRIST_OFF, 13 RTC_LOST, 14 DOUBLE_TAP, 15 BOOT, 16 SET_RTC, 18 PAIRING_MODE,
23 BLE_BONDED, 24 / 25 heart-rate broadcast enabled / disabled, 33 / 34 live heart rate on /
off, 37 to 39 ship mode, 63 EXTENDED_BATTERY_INFORMATION [B: names from whoomp and OpenStrap
enums; only 3 and 14 are confirmed against real WHOOP 5.0 frames, A]. The alarm and haptic
events 56 STRAP_DRIVEN_ALARM_SET, 57 STRAP_DRIVEN_ALARM_EXECUTED, 58 APP_DRIVEN_ALARM_EXECUTED,
59 STRAP_DRIVEN_ALARM_DISABLED, 60 HAPTICS_FIRED and 100 HAPTICS_TERMINATED (cause in payload
byte 1) are decoded into `alarm` (3.11) [B; 57 then 60 once on a real MG, A: NOOP]. Ids 48, 61,
62, 110, 112, 115, 116, 120 were seen on a real WHOOP 5.0 without a name [A: LeonardSEO]. An
unknown id is returned with its number and payload.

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
called a wrap count by LeonardSEO [B]; it equals the data range's wrap count on the owner's band
[A: owner log]); `packetCount` = u32 at inner 9; `tokenProblem` (see 5.4). HISTORY_START carries
a time and then three words whose meaning is not known (Ember reads no token or count from it);
HISTORY_COMPLETE carries a time and no token [A: owner log].

**`packetCount` on WHOOP 5.0** is the number of frames the band sent on the data characteristic
strictly between this batch's HISTORY_START and its HISTORY_END: history records of every
version, events and console lines, not the START and END themselves [A: owner log, firmware
50.41.1.0: true of all 34 batches in the log, 41 to 92 frames each, and summed over one download
it equals the band's own end-of-transfer statistics]. Metadata frames are never counted. An
earlier reading of this file ("frames of all types in the batch") left START and END open, and
the simulator used to count them; both are corrected. On WHOOP 4.0 its meaning is not
established [C]. How Ember uses it: 5.3.

**An unacknowledged HISTORY_END is sent again** every 2.5 s, four times, each time as a new
frame (new band-side counter and time) with the same token and count [A: owner log, three
transfers]. What the band does next is in 5.4. A token need not be new: at the live end of the
history the next batch can end in the same page and carry the same token (5.5) [C: Ember's
simulator; not yet seen on a real band].

### 4.3 Live heart rate (type 40)

`[40][seq][unix u32 @2][sub-seconds u16 @6][heart rate u8 @8][interval count u8 @9][u16 ms @10…]`,
the same on both generations [A: NOOP real frame, heart rate matched `0x2A37` at the same
instant; A4: whoomp]. `ParsedRealtime.sample` is the gated `BandSample`; it is absent when the
band's clock is implausible, in which case stamp `hrRaw` with the phone's time.

### 4.4 History records (type 47)

Header, both generations: `[47][version @1][flags @2][index u32 @3][unix u32 @7][sub-seconds u16 @11]`
[A / A4]. `index` counts records; consecutive records differ by 1. Use `(version, index,
unixRaw)` to drop repeats after an interrupted transfer: records of different versions can share
`(index, unixRaw)` (version 26 below) [A: owner log].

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

Version 18 on firmware 50.41.1.0: the records the owner's log holds in full decode to plausible
values in every field Ember reads, one record per second with the index rising by 1 [A: owner
log, six records].

Version 26 in a real download [A: owner log, firmware 50.41.1.0; seen through batch summaries
and counts only, because no version-26 frame was logged in full]: one download of 810 version-18
records also carried 40 version-26 records, which together describe one optical burst of about
40 s. The band wrote them to flash 40 to 45 s after the burst, after newer version-18 records,
so arrival order is not time order: a summary has to take the earliest and the latest time,
not the first and the last. Every one of the 40 had an `(index, unixRaw)` already used by a
version-18 record (850 history frames arrived; keyed on `(index, unixRaw)` alone they counted
as 810), so a repeat key without the version would drop them. LeonardSEO describes such bursts
as about 40 s long, about every 19 minutes [B: LeonardSEO]. The layout in the table is not yet
checked against a real version-26 frame of this firmware: Ember now notes the first record of
each version on every connection and logs it in full when the detailed log is on, so the next
shared log can settle it. Version 26 gives no heart-rate sample, so it does not reach minute rows or sleep.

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
| 49 | u16 | step counter (wraps) | `sample.stepCount`, `extra.stepCounter` |
| 51 | u16 | cadence-like | `extra.cadence` |
| 55 | u8 | activity: 0 still, 1 walking, 2 running | `extra.activity` |
| 61, 63 | i16 | two temperatures, tenths of a degree C | `extra.auxTempC` |
| 65 | u16 | skin temperature, hundredths of a degree C | `extra.skinTempC`, `extra.skinTempRaw` |
| 67, 69, 71 | u16 | status words | `extra.statusWords` |
| 73 | u8 | bits 4..5: 0 wake, 1 still, 2 sleep, 3 up | `extra.bandState` |
| 74 | u8 | SpO2 byte: a percentage or a status code, filled during sleep | `extra.spo2Raw`, `extra.spo2Candidate` (70..100 only) |
| 98, 99 | u8 | optical baselines; 0 and 0 = off wrist | `extra.opticalBaseline` |
| 100, 101 | u8 | optical amplitudes; 128 and 128 = no quality | `extra.opticalAmplitude` |

The step count at 49 is a running total, not steps per record: it rises while the wearer moves,
stands still at rest and wraps at 65536, with no reset at midnight [B: NOOP, OpenStrap].
Steps are the sum of its rises between records. NOOP first read the low byte alone and summed
the values, and reported about 24 times too many. OpenStrap points out that only this behaviour
is established and "steps" is the reading of the client projects. On the owner's band the six
records logged in full were taken at rest and their count does not move [A: owner log], which fits
and proves nothing (8, question 22). Ember adds a rise only between records at most 5 s apart and of at most
100 (`stepsBetween` in `src/lib/health/samples.ts`), so a count that starts again at 0 adds
nothing, and it takes no count off the wrist. A WHOOP 4.0 has a similar count in its version 24
records; against hand-counted steps it read 5 to 41 % high, and it credits the start of a walk
8 to 20 s late, 11 to 13 at once [A4: OpenStrap]. Ember does not read that one.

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
   bonding wall of section 6.2, not a bug. NOOP skips this step on a WHOOP 5.0 / MG and
   subscribes only in step 6, because a refused early subscription wedged one owner's bond
   [A: NOOP]; on the owner's band Ember's order worked on every connection in the log (1.1)
   [A: owner log].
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
   SEND_HISTORICAL_DATA [A4: OpenStrap/research HCI capture; Ember leaves GET_ALARM_TIME out: on
   the allowlist it is WHOOP 5.0 only, inside the alarm flow of 3.11, and the handshake does not need it].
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

0. Before asking, make sure the band is not still in an earlier transfer (5.4): a request made
   then is answered SUCCESS and ignored [A: owner log]. Ember waits until the band-busy time
   of 5.5 has passed.
1. Write `startHistory(generation, seq)` with response. A COMMAND_RESPONSE for opcode 22
   follows on `commandResponse` [A: owner log]; do not wait on it, and do not trust it: only a
   HISTORY_START shows the transfer began (3.7). No START within 6 s: ask again (5.5).
2. On `data`: METADATA **HISTORY_START**. Open a batch: clear the batch buffer and the problem flags.
3. On `data`: **HISTORICAL_DATA (47)** frames, about 56 per batch on a WHOOP 5.0 in normal
   recording [A: LeonardSEO: 1 778 209 records in 31 833 batches]; 41 to 92 frames per batch
   (6 to 60 version-18 records) in the owner's log [A: owner log]. EVENT (48), CONSOLE_LOGS (50)
   and type 52 frames can be mixed in [A: NOOP; A: owner log for events and console lines].
   Append every frame that arrives on `data` to the batch buffer, once: an exact repeat of a
   frame already in the batch (the same bytes) is left out. Frames on the `events`
   characteristic are live events, not part of the batch, and the band does not count them.
4. On `data`: METADATA **HISTORY_END** with `token`, `trimPage`, `packetCount`.
5. Decide whether the batch may be acknowledged. All must hold:
   - the connection that received this end is still the current one (never write a token from an earlier connection) [B: OpenStrap/edge];
   - this batch's HISTORY_START arrived in this transfer (an END without its START is stored and never acknowledged);
   - no deframer problem on `data` since the HISTORY_START: garbage, an unknown format, a `crc32` failure of any packet type, or a `timeout` (something was lost or damaged: do not acknowledge, the band will send the batch again) [C: Ember; the owner log had none in 34 batches];
   - the phone reported no dropped notification on `data` since the last decision (beacio's overflow event, 6.3) [C: Ember];
   - WHOOP 5.0: at least `packetCount` distinct frames arrived between START and END (4.2). Fewer is a loss; more is noted and loses nothing [A: owner log for the meaning; C: Ember for the rule]. WHOOP 4.0: a difference is only noted;
   - `end.tokenProblem` is null (5.4);
   - it is not a dry run (a dry run never acknowledges);
   - the batch's raw frames are **durably stored** (the IndexedDB transaction has completed, not merely been started) [A: NOOP, OpenStrap/edge, mihirsavadi all hold the acknowledgement until storage succeeded].
6. Write `ackHistory(generation, seq, end)` with response. An END with zero records is
   acknowledged like any other [A: NOOP]. From here the band may discard everything up to `trimPage`.
   On the owner's band Ember wrote the acknowledgement 5 to 15 ms after the END in 30 of 32
   cases [A: owner log].
7. The band sends the next HISTORY_START, 0.04 to 0.16 s after the acknowledgement (once
   0.84 s) [A: owner log]. Repeat from 2.
8. Finish on any of the endings in 5.4.

What the band does with acknowledged data: it moves its trim position to the token's page and
never serves those records again, to this app or to the official one. The pages stay on flash
until the ring overwrites them, but no known safe command reads them back [A: LeonardSEO]. So
**the first client to acknowledge a record is the only one that ever gets it**, and the raw
frames Ember stored are the only copy. Keep them exportable.

Things to do while downloading:

- Drop repeats: after an interrupted transfer the band re-sends everything after the last
  acknowledged batch [A: NOOP; A: owner log, after a dry run and after a reboot]. Key on
  `(record.header.version, record.header.index, record.header.time.unixRaw)`: a version-26
  record shares index and time with the version-18 record of the same second (4.4) [A: owner log].
- Compare the frames received with `packetCount` (step 5). How others do it: OpenStrap/edge
  compares the count with every frame of the batch except metadata, one-sided (a surplus
  passes, because the band can re-deliver frames); its first three attempts demand every frame,
  from the fourth attempt it tolerates up to two missing frames, attempts 1 to 14 answer the
  END with a failure result and the 15th aborts, and a 2-minute latch outlasts the band's
  re-offers [B: OpenStrap/edge]. NOOP does not compare and acknowledges after durable storage
  [B: NOOP]. Ember never accepts a shortfall on a WHOOP 5.0: the batch is stored, not
  acknowledged, and the round asks again once the band has left the transfer (5.5), at most
  twice; then the download ends as damaged and the band keeps the batch. An earlier version of
  this file said OpenStrap/edge "refuses once, then accepts"; that was wrong.
- Store raw frames whether or not they decode (`unknown: true` records included).
- Do not send hello, clock or any other command during the transfer except the acknowledgements
  (and `abortHistory` to stop) [A4: NOOP]. That includes the live heart-rate keep-alive and
  every other page on the same link: on the owner's iPhone another tab's keep-alive reached the
  band in the middle of a download, and the one slow cycle of that download followed it (cause
  not proven) [A: owner log]. Ember lets one page use the band (6.1). During a transfer it
  sends only acknowledgements and ABORT; while the band is busy after one (5.5) it sends
  nothing at all, the next request included. Disconnect then closes the link without switching
  live heart rate off (the next handshake sets it again), and a reconnect within the busy time
  writes nothing, not even the hello, until it has passed. The handshake checks again before
  each of its commands, so an END it hears after the hello holds the next command back too.
  Another page that takes the band, or opens while the band may still be in a transfer a page
  left open, waits the same way: the pages share the band-busy time (5.5, 6.1) [C: Ember].

### 5.4 How a transfer ends

| What arrives | Meaning | Action |
|---|---|---|
| METADATA HISTORY_COMPLETE (3) | Nothing left. On a WHOOP 5.0 it can come while up to about 6 pages are still unsent [B: NOOP]. The band ends the transfer at once; a new request starts a new one at once [A: owner log]. | Stop. No acknowledgement. |
| HISTORY_END that Ember leaves unacknowledged (dry run, damaged batch, saving failed, cancel, caught up) | The band stays in the transfer: it sends the same END again every 2.5 s, four times, then leaves 12.5 s after the first END (2.5 s after the fourth repeat). Until then a SEND is answered SUCCESS and ignored, and ABORT does not shorten the wait [A: owner log, three transfers: exit 12.50 to 12.52 s after the first END, 12.72 to 13.00 s after the START]. | Store the batch, do not acknowledge, and ask again only after the band-busy time (5.5). |
| HISTORY_END whose `tokenProblem` is not null: trim word `0xFFFFFFFF` | The band's "no valid page" marker. After a transfer that delivered data it means caught up; on the first batch of a session it means the band holds no history (clock or charge state) [A: NOOP]. | Keep what arrived. **Do not acknowledge.** Stop. |
| Nothing for 60 s after the transfer started | The band went quiet. Common on a deep backlog: a WHOOP 5.0 often ends a session this way instead of sending COMPLETE [A: NOOP]. | End the session without acknowledging the open batch; it will be sent again. |
| No HISTORY_START within 6 s of a request | The band is still in an earlier transfer, or ignored the request [A: owner log for the first]. | Ask again (5.5), at most 3 requests per round. |
| A reboot | The band keeps its flash pointers: the next download started at the trim page and served everything never acknowledged; the only gap was the time it was off the wrist [A: owner log, one reboot]. At boot its console printed "BLE: Disabled, Abort Historical." [A: owner log], so a reboot presumably ends a transfer too [C]. | Reconnect and sync again. |
| Link lost | | Same; `Deframer.reset()`; reconnect and start again from 5.1. The band-busy time still applies after the reconnect: the handshake waits for it before each of its writes, the first included [C: Ember; whether the band leaves a transfer when the link drops is not known]. |

Source disagreement on the `0xFFFFFFFF` row: NOOP acknowledges an END with trim `0xFFFFFFFF` like any
other. This module refuses to build that acknowledgement (`ackHistory` throws,
`endTokenProblem`), because nothing shows what the band does with an acknowledged marker and
there is no real page to release. The cost is that a band which sent records in that same batch
will send them again next time; the repeat filter absorbs that. See open question 7.

After a quiet ending in which the trim page advanced, ask again with `startHistory` while
`pagesBehind` is still large; stop when a session does not advance the trim page
[A: NOOP's auto-continue]. Otherwise NOOP repeats the download every 15 minutes while connected,
and the official app every 10 minutes with a GET_DATA_RANGE before each [A: NOOP, LeonardSEO].
Whenever Ember asks again, it first waits out the band-busy time (5.5).

### 5.5 Timeouts and retries

| Situation | Value | From |
|---|---|---|
| Idle watchdog during a transfer, re-armed by every frame of type 47, 48, 49, 50, 56 | 60 s, counted only once the HISTORY_START has arrived (20 s cut sessions short) | A: NOOP |
| Band re-sends an unacknowledged HISTORY_END | every 2.5 s (2.47 to 2.52 s), four times, each a new frame with the same token and count; then it leaves the transfer 12.5 s after the first END. Ignore repeats of a token already handled in this transfer, but never an END that closes a batch whose HISTORY_START came after it: the band repeats an END only until it starts the next batch, and at the live end of the history a short next batch can end in the same page (about 15 s of recording, 6.7) and so carry the same token. Taking that END for a repeat left the batch unconfirmed and the download waiting for the idle watchdog, round after round. A copy of an earlier transfer's END that arrives late, after the request but before this transfer's HISTORY_START, does not count: notifications on `data` arrive in order, so everything after the START is this transfer's, and the band serves an unacknowledged batch again with the same token | A: owner log, firmware 50.41.1.0, three transfers; B: OpenStrap/edge; C: Ember for the late copy and the same token |
| **Band busy** after a transfer that left an END unacknowledged (dry run, damaged, saving failed, cancelled, caught up, link lost, handed to another page) | until the first unacknowledged END + 14 s; if no END arrived, the START + 15 s; if no START arrived, the request + 15 s. No request, keep-alive or other command before then, not even live heart rate off on Disconnect; kept across a reconnect, whose handshake waits for it before the hello and again before each later command. Shared with the other pages of the browser (6.1): a page writes the time when it asks, when a START or END arrives, after each acknowledgement and when a transfer ends without one, and clears it at HISTORY_COMPLETE; another page reads at most 15 s of it. A page that takes the band from a tab that was downloading counts it as busy for 15 s | C: Ember, with 1.5 to 2 s of margin over A: owner log (exit 12.50 to 12.52 s after the first END; START to END at most 0.51 s) |
| Handshake still waiting for the band | after 30 s of waiting (twice the longest band-busy time) the handshake stops without a write and closes the link; the screen says the band is still busy with an earlier transfer and to tap Reconnect a minute later. While it waits, the screen shows the seconds left | C: Ember |
| A stray history frame (a repeated END, an END without its START, a record or metadata outside a download) | busy until at least its arrival + 4 s (the band leaves 2.5 s after its last repeat) | C: Ember, from A: owner log |
| **Start watchdog**: no HISTORY_START after a request | 6 s (observed: request to START 0.05 to 0.12 s, acknowledgement to next START at most 0.84 s) | C: Ember, from A: owner log |
| Asking again after the start watchdog | if a stray END arrived since the request, after the band-busy time; if nothing arrived, after 1.5 s. At most 3 requests per round, the third no earlier than 15 s after the first, so a whole exit window has passed even if its repeats were not seen | C: Ember |
| Damaged batch (stored, not acknowledged) | ABORT, then ask again after the band-busy time; at most 2 retries, then the download ends as damaged | C: Ember |
| Acknowledgement write fails | retry up to 3 attempts, 200 / 400 / 600 ms apart, then drop the link and reconnect | B: OpenStrap/edge |
| Wait before the first SEND_HISTORICAL_DATA | about 1.5 s after the clock and data-range exchange | A: NOOP |
| Reply to an ordinary command | no source gives a figure; allow 5 s, then treat as unanswered | C: Ember |
| GET_DATA_RANGE | PENDING first, the answer after; allow 10 s in total | A for the two-step reply; C for the figure |
| Keep-alive while connected | NOOP: every 30 s, but it re-sends TOGGLE_REALTIME_HR only to a WHOOP 4.0 (3.8). Ember: at most every 60 s, only while a visible screen shows live heart rate, not while the standard broadcast delivered a beat in the last 10 s, never while the band is busy | A: NOOP; C: Ember; A: owner log for the cost (3.8) |
| Unfinished frame in the deframer | `partialTimeoutMs` of 2000 to 5000 | C: Ember |
| Reply to an alarm command (66, 67, 69) | one write, never sent again; 10 s, then "unknown" (never "accepted") | C: Ember |
| Test buzz (19) | PENDING first (interim); the final reply within 15 s, otherwise "sent, but the band didn't confirm the buzz" | A for PENDING [NOOP]; C for the figure |
| Quiet before an alarm command | no history frame for 5 s, and the band-busy time over | C: Ember |
| This device's storage during a download (saving a batch, reading the newest stored minute, storing the decoded readings, working out the health numbers, pruning) | 30 s each (time the page spent suspended not counted); then Ember waits for it no more in that download. A save that did not finish is never acknowledged: the download ends `save-failed`, says this device's storage stopped answering, and the band keeps the batch. Readings not stored in time are decoded from the raw frames the next time Ember opens, and the ending says so. Stop, a lost link, another tab taking the band and the page closing end the download at once; a save still under way gets 1 s more, and nothing is acknowledged after it | C: Ember |

A command that comes back FAILURE or UNSUPPORTED is not retried with the same bytes.

All of Ember's values are in `DEFAULT_TIMINGS` (`client.ts`): `busyAfterEndMs` 14 000,
`busyAfterStartMs` 15 000, `busyAfterRequestMs` 15 000, `strayFrameBusyMs` 4000,
`startWatchdogMs` 6000, `quietRetryMs` 1500, `maxRequests` 3, `lastRequestAfterMs` 15 000,
`historyIdleMs` 60 000, `keepAliveMs` 60 000, `alarmReplyMs` 10 000, `buzzReplyMs` 15 000,
`alarmQuietMs` 5000, `storageWaitMs` 30 000. The band-busy times run on the monotonic clock;
the time shared with other pages is wall-clock milliseconds in localStorage
(`ember-band:busy-until:<band id>`; never for the built-in simulator, which each page has its own of).
`dump.test.ts` replays the owner log's timing with synthetic frames and the simulator's model
of the transfer (a trial download then a sync 2 s and 12.4 s later, a late copy of the trial's
END between the next request and its START, a stale END during a new request, a request
ignored three times, a missing frame, a trial download whose batch arrives incomplete, a
dropped notification, repeated frames, another page taking the band mid-download, Disconnect
during or right after a transfer, a reconnect within the band-busy time). `sharedlink.test.ts`
runs two pages over one link: a page that takes the band from a page suspended mid-download,
a page that opens during another page's trial transfer, an END heard after the hello, and a
band that stays busy.

### 5.6 Live heart rate

Either write `setRealtimeHr(generation, seq, true)` and read type-40 packets on `data`
(needs the encrypted link), or subscribe to the standard `0x2A37` (no bond; may be silent, see
3.9). Write `setRealtimeHr(…, false)` before disconnecting, unless the band may still be in a
transfer (5.5): then nothing is written and the link just closes.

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

Measured in a browser: Safari on an iPhone with the beacio extension, WHOOP 5.0, firmware
50.41.1.0 [A: owner log, two complete downloads]:

- 613 records in 13 batches in 8.4 s (72 times real time) and 810 records in 19 batches in
  6.6 s (123 times real time; 133 times over the wall-clock span, which included a gap off the
  wrist).
- About one version-18 record per second of wear, about 15 s of wear per flash page, and 145 to
  162 bytes per record once the events and console lines in the batches are counted.
- A night of 8 hours therefore takes about 4 to 7 minutes on that phone [C, arithmetic].

Web Bluetooth adds a JavaScript event per notification and gives no control over MTU or
connection interval; nothing is measured on Android Chrome yet, expect the same order of
magnitude [C]. The person has to keep the page open and the phone near the band for the whole
transfer; a transfer cut short loses nothing (5.3) and resumes from the last acknowledged batch.

WHOOP 4.0: NOOP describes sessions of about a minute each, oldest first, needing many sessions
for a deep backlog [A4]; no rate was measured in the sources read.

## 6. Operational notes

### 6.1 One connection at a time

The band accepts one connection and stops advertising while it has one [A: mihirsavadi]. If the
official WHOOP app is running on any phone nearby, even in the background, it holds the band
and the device picker shows nothing. The person has to quit the official app completely (or
switch Bluetooth off on the phone that runs it) [A: NOOP, mihirsavadi]. Staying out of the
official app also avoids firmware updates, which arrive through it (6.4).

**Several pages on one link.** On an iPhone the beacio extension keeps one link to the band for
the whole browser, and every tab of the site that connected receives every notification:
history batches another tab asked for, its command replies, and the repeated ENDs of its
transfers. Background tabs received them up to about 53 s late [A: owner log, five pages in one
evening]. Each tab that sent commands made trouble for the others: one tab's keep-alive reached
the band during another tab's download, one tab's dry run left the band in its transfer so that
another tab's request was ignored, every tab's keep-alive wrote console lines into flash (3.8),
and in an earlier download the band logged two acknowledgements for several batches [A: owner log].
So exactly one page uses the band at a time (`owner.ts`: a Web Lock plus a BroadcastChannel);
the others neither write nor decode what they overhear, and a page that loses the band stops
writing at once, acknowledgements included. Ownership is checked immediately before every
write and again as the write leaves the transport's queue; a page that was hidden also asks the
lock manager as the write leaves the queue (once per write; writes waiting together share one
question), so a write queued before iOS suspended the page cannot go out after another tab took
the band. A write refused there is noted in the log below its TX line. The lock manager listing
another tab, or no tab at all, as the holder of the lock this page was granted counts as lost.
A tab that hands the band over says "released" only once its lock is free, and the asking tab
looks for the free lock for about a second more, because a lock manager in another process can
still list the lock for a moment.

The tab that lets go writes nothing more, not even ABORT, so the band can still be in that tab's
transfer when the next tab greets it. The pages therefore share the band-busy time (5.5)
through localStorage, and a tab that takes the band from a tab that was downloading counts the
band as busy for 15 s; its handshake writes nothing until then [C: Ember; Ember tests in
`owner.test.ts`, `tabs.test.ts`, `dump.test.ts`, `sharedlink.test.ts`].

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
similar) [P: the extension's SDK documentation]. On the owner's iPhone, Safari with beacio
connected, got the encrypted link, streamed live heart rate and completed downloads [A: owner log].

- The extension does not load in a page opened from the Home Screen as a web app, in a Private
  Browsing tab, or in another iPhone browser, and it has to be allowed for the site. A site that
  was not allowed fails the device request with a NotFoundError whose text is "User has not
  enabled Web Bluetooth for this origin."; `transport.ts` tells these cases apart
  (`detectSupport`, `mapGattError`) and the Band screen gives the steps for each [P].
- iOS suspends a page that is in the background. The extension buffers notifications per tab and
  delivers them in order when the page resumes, so timers must not count the time the page was
  suspended (`patientTimeout` in `client.ts`), and a history download needs the page open and
  the screen on (`useBand.ts` holds a screen wake lock while one runs) [P]. On the owner's
  phone a live packet from before a suspension of about 8 minutes arrived when the page came
  back [A: owner log].
- The buffer is limited (up to one hour and 16 MB per site in the current implementation). When
  it has to drop notifications, the extension fires a `beacio:overflow` event on the
  characteristic, with the number lost in `detail.lostCount` when it knows it [P: beacio SDK
  documentation]. `transport.ts` passes it on as `onOverflow`; during a download a drop on
  `data` means the batch cannot be complete, so it is stored and not acknowledged (5.3) [C: Ember].
- **NetworkError after a suspension.** When the owner's page came back after that suspension, its
  first write failed with `NetworkError: Extension reconnecting - please retry`, the link
  dropped about 4 s later, and a new Reconnect worked [A: owner log]. Handles taken before a
  disconnect fail after a reconnect: get the services and characteristics again after every
  `gatt.connect()` [P: beacio SDK documentation]. Ember treats that error as a lost link and
  reconnects with fresh handles. When it hits the first write of an automatic reconnect (the
  page just opened), that attempt tries once more, quietly, before the screen says the
  connection was lost [C: Ember].
- On the owner's phone the hello was answered on every connection in the log, so the browser
  had the encrypted link; whether iOS asked to pair the first time is not in the log (open
  question 2) [A: owner log].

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
- The owner's band, on firmware **50.41.1.0**, was recording, and served history and live heart
  rate to Ember [A: owner log]. The log cannot show the state of a membership, so this settles
  nothing for 50.43.x and later.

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
- A reboot loses nothing. The owner's band rebooted after three double taps (its events: three
  DOUBLE_TAP, then BOOT and PAIRING_MODE); at boot it rescanned its flash, and the next download
  started at the old trim page and served everything never acknowledged, continuous apart from
  the time the band was off the wrist [A: owner log]. That the band's pairing-mode gesture
  causes such a reboot is plausible but not shown [C].

### 6.6 Privacy

A hello reply holds the serial number and device key material; the advertised name holds the
serial. `describeFrame` never prints them. Do not log `ParsedResponse.body` for opcodes 35 and 145.

The diagnostics characteristic is a leak too. Soon after connecting, the owner's band sent two
chunks there, 244 and 55 bytes, that are not WHOOP frames; they hold the firmware and hardware
strings and a long identifier in plain text (their format is not established; one reading is a
crash-report format) [A: owner log]. Ember never deframes them: the log notes their length
only, with "contents withheld", and they are not stored. History records are left out of the
log unless the person switches the detailed log on; then only the first records of each
connection, and the first of each version, are logged with their readings.

### 6.7 Automatic download, band check and band work

- **Automatic download** (`useBand.ts`; switch in kv `band:autoSync`, on by default). When a
  connection becomes ready in the tab that has the band, with the page in front, Ember starts a
  normal download by itself only if: the switch is on; a download the person started has
  finished on this band before (`fullSyncAt` on the device record, set only when a download
  that is not a trial ends complete or caught up); that last finished download is at least 15
  minutes old; the last download did not end damaged, unconfirmed (`ack-failed`) or unsaved
  within the hour; and no download (or its wait for the band), trial or alarm command runs.
  Never a trial, never two at once; a tab without the band starts nothing and writes nothing.
  The 15 minutes follow the working clients' rhythm (5.4: NOOP every 15 minutes, the official
  app every 10 [A: NOOP, LeonardSEO]); the rest are Ember's own rules [C]. The first download is
  left to the person because the first backlog is the long one and needs the page in front and
  the screen on (5.7, 6.3) [C].
- **Every hour** (asked for by the owner): while a connection lasts, Ember looks once a minute
  whether the last download, however it ended (`fullSyncAt`, `lastDownload.at` or the last hourly
  decision, the latest of them), is an hour old; if so, and the rules above allow it, a normal
  download starts by itself on that connection. When the rules do not allow it, it stays quiet
  (the screen keeps what it said, and the log is not written each minute). With the page hidden
  it is decided once the page is in front again [C: Ember tests]. Nothing runs while the page is
  closed or suspended: a web page has no Bluetooth in the background, so there is no background
  sync [C]. This adds no command: the download is the same as the one after connecting.
- A connection that becomes ready while the page is hidden downloads once the page is in front
  again, under the same rules, if the connection is still there [C]. So does a connection that
  lasted while the page was hidden for 15 minutes or more, for example a phone locked overnight
  while the band stayed connected [C: Ember tests]. The daily alarm re-arm (3.11) waits for the
  automatic download and runs after it ends, however it ended [C: Ember tests]. A re-arm already
  under way when the page comes back in front ends first, and the download is decided after it
  [C: Ember tests].
- Under the switch the screen says why none started on the connection. Once a download the
  person started has finished there, it says instead that Ember downloads by itself from the
  next connection; a reason about the last download that a later one made untrue is said again
  [C: Ember tests].
- The band check's Last download row comes from the device record. A record an earlier version
  wrote has only `lastSyncAt` (a download that finished or went quiet): the row then says when
  that sync ended ("Synced, 59 min ago"), never "None yet" [C: Ember tests].
- **Band check** (`check.ts`), built only from what the connect procedure asks anyway (no extra
  command): firmware (hello); battery as one number (the standard battery service on a WHOOP 5.0,
  the hello on a WHOOP 4.0, 1.2); the clock (its offset before Ember set it, set, or stopped,
  3.4); the command channel (answered, refused as an unpaired link refuses, or no reply, 6.2);
  recording (the data range's newest page within 6 hours, 6.4); history waiting (pages behind,
  and hours as pages × 15 s, an estimate from about 245 pages an hour, 5.7
  [A: LeonardSEO, owner log]); live heart rate within 15 s of the handshake; and how the last
  download ended (the device record). One log line per connection (`band check: ...`), also
  kept in the header of the log export, since a long download pushes the handshake far back
  [C: Ember].
- **End-of-download sentences** (`endings.ts`) never state a cause as certain. The lapsed
  membership is named only as a possibility, only on firmware 50.43 and later (6.4:
  OpenStrap/edge readme, community reports [B / C]), and only when the band answered commands,
  said pages were waiting and sent nothing; never on the owner's 50.41.1.0 [C].
- **Log**: notes, states and commands are kept apart from download traffic (each batch's frames
  and summary, the acknowledgements and their replies; the newest 1000 lines), so the notes of
  a connection stay in the export however long the download [C: Ember tests].
- **Band work**: while a download (its waits for the band included), an alarm command or the
  band check runs, the page reports band work (`src/app/work.ts`), and an app update waits with
  "Wait for the band to finish, then update". The report ends on every way out: finished,
  failed, cancelled, link lost, the band taken by another tab, and at once on pagehide
  [C: Ember tests]. A download ends even when this device's storage stops answering (5.5), so a
  page shown again from the back-forward cache reports nothing [C: Ember tests].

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
| WHOOP 5.0 battery reply | whole percent (one real reply; the owner log agrees) vs tenths (WHOOP 4.0 habit) | whole percent | 3.5 |
| R-R unit on WHOOP 5.0 | 1/1024 s (standard, first readings) vs ms (measured) | ms | 4.6 |
| `0x2A37` without a bond | silent until enabled (mihirsavadi) vs works (NOOP) | handle both | 3.9 |
| Standard broadcast toggle | listed for both generations vs a stored setting that reading data never needs | refused (`DO_NOT_SEND`) | 3.2, 3.9 |
| GET_ADVERTISING_NAME (141) on WHOOP 5.0 | listed with body `01` vs body `01` reboots the band (brennenawana/openwhoop) | refused (`DO_NOT_SEND`) | 3.2, 3.10 |
| WHOOP 5.0 versions 24 / 25 | one candidate layout (goose) vs "never built" (OpenStrap) | returned as unknown | 4.4 |
| Subscribe order | before the hello and again after it (goose, LeonardSEO; worked on the owner's band) vs only after the hello on WHOOP 5.0 / MG (NOOP); responses, events, data (NOOP) vs data, responses, events (whoof) | before and after; responses, events, data | 1.1 |
| ABORT_HISTORICAL_TRANSMITS | stops a running transfer (NOOP, OpenStrap) vs the band stays in the transfer until its exit, 12.5 s after the first unacknowledged END (owner log) | band treated as busy after every ABORT | 3.7, 5.5 |
| `packetCount` | frames of all types in the batch (OpenStrap/edge, which tolerates two missing from its fourth attempt) vs frames strictly between START and END on the data characteristic (owner log, 34 of 34 batches) | the owner log's meaning; on WHOOP 5.0 a shortfall is never acknowledged | 4.2, 5.3 |
| Repeat key for history records | `(index, time)` vs `(version, index, time)` (a version-26 record shares index and time with a version-18 one, owner log) | `(version, index, time)` | 4.4, 5.3 |
| Keep-alive | NOOP re-arms every 30 s (this file's earlier reading) vs NOOP re-arms only a WHOOP 4.0 (its current source) | at most every 60 s, only while a visible screen shows live heart rate | 3.8, 5.5 |
| Filler R-R of 500 ms | drop (tanarchytan) vs keep | kept; left to analytics | 4.7 |
| WHOOP 5.0 DISABLE_ALARM body | `02 FF`, all slots (one static reading of the Android app, documentation; no reply logged) vs `02 01` (official iOS app captured on a real WHOOP 5.0, with the band's reply) | `02 01` | 3.11 |
| GET_ALARM_TIME reply byte 1 on WHOOP 5.0 | the slot (NOOP) vs an "active" flag (OpenStrap; the iOS symbols lean this way) | only body[1] = 1 with the exact time counts; a "no alarm" reading is never trusted | 3.11 |
| Final reply to the test buzz | detail 5, played (NOOP's alarm document) vs detail 1 (NOOP's changelog, about a third-party app) | "played" only with 5; otherwise "sent, but not confirmed" | 3.11 |
| SET_ALARM_TIME length on WHOOP 5.0 | 20 bytes (goose; OpenStrap says a band refuses it unpadded) vs 21 bytes (openwhoop, NOOP, OpenStrap) | 21; with Ember's padding both make the same frame, and only one shape is listed | 3.11 |
| Sub-seconds of the alarm record | from milliseconds (NOOP) vs zero (the official record) vs a time-zone offset (one guess, refuted by captures at two offsets) | zero | 3.11 |
| Last byte of the alarm record | "crescendo" (NOOP) vs Type (official iOS symbols) | `00` under either name | 3.11 |
| RUN_ALARM and slot 1 | deletes it (NOOP) vs leaves it armed (OpenStrap) | never sent | 3.11 |
| Daily repeat | none: one-shot only, no automatic re-arm (safety review) vs re-armed from the app every day (NOOP) | re-armed once per connection after the download, and once more for an alarm time that passes while a connection lasts, with the bounds of 3.11 | 3.11 |

## 8. Open questions, by risk

Each has the cheapest experiment the owner can run with the band and a diagnostics screen.

1. **Does a WHOOP 5.0 with a lapsed membership on its current firmware hand out data at all?**
   (6.4) Experiment: connect, read the firmware from the hello reply, turn live heart rate on
   for 30 s, then ask for history once. Record: firmware string, whether type-40 packets
   arrive, whether HISTORY_START and type-47 frames arrive, any CONSOLE_LOGS text. Before that,
   do not open the official app (it may update the firmware). Firmware 50.41.1.0 handed out
   both [A: owner log]; still open for 50.43.x and later.
2. **Can a browser on the owner's phone get the encrypted link?** (6.2, 6.3) Experiment: with
   the official app quit, connect and write the hello. Success is a COMMAND_RESPONSE for opcode
   145. On a security error: try once more after putting the band in pairing mode; note exactly
   which call failed and with what message. Answered for Safari with beacio on the owner's
   iPhone: yes (6.3) [A: owner log].
3. **Does the band still hold history, and is it still recording?** Experiment: `getDataRange`;
   `pagesBehind`, `oldestUnix`, `newestUnix` answer it. Reading does not change anything.
   Answered for the owner's band: yes to both (6.4) [A: owner log].
4. **Is acknowledging safe to do before the person has decided to leave the official app for
   good?** It is irreversible (5.3). Experiment: none needed; offer a "download without
   acknowledging" dry run first (receive one batch, store it, send `abortHistory` instead of the
   acknowledgement) and compare the decoded heart rate with what the person remembers. Ember
   offers this as the trial download; afterwards the band stays in its transfer for about 13 s
   and ignores requests (5.4), which Ember now waits out.
5. **Clock opcodes on the owner's firmware.** Experiment: `getClock` with both variants; note
   which answers and with which result code. GET_CLOCK (11) is answered on 50.41.1.0 [A: owner
   log]; 146 / 147 were not needed and are untried.
6. **WHOOP 5.0 battery reply unit.** Answered for 50.41.1.0: whole percent (3.5) [A: owner log].
7. **What follows an unacknowledged END with trim `0xFFFFFFFF`.** Experiment: when one arrives,
   log what the band sends in the next 60 s (COMPLETE, a repeat every 2.5 s, or silence).
8. **Browser throughput.** Answered for Safari with beacio on an iPhone: 72 to 133 times real
   time (5.7) [A: owner log]. Still open for Android Chrome.
9. **`packetCount` meaning on WHOOP 5.0.** Answered for 50.41.1.0: the frames strictly between
   HISTORY_START and HISTORY_END on the data characteristic (4.2) [A: owner log, 34 batches].
   Every batch line in the log still shows frames received beside the band's count, so a
   firmware that counts differently shows up at once. Open for WHOOP 4.0.
10. **Standard broadcast toggle on a WHOOP 5.0** (3.9). Closed: the toggle changes a stored
    setting and is refused (3.2). The owner's band had the broadcast on [A: owner log].
11. **WHOOP 4.0 data-range layout and capacity.** Only with a WHOOP 4.0: log the raw body of a
    GET_DATA_RANGE reply.
12. **WHOOP 5.0 versions 16, 17, 24, 25.** Count the `unknown` records by version and length
    during a normal download; their raw frames are kept, so a later decoder can read them.
13. **Version 26 layout on a real frame** (4.4). Experiment: one download with the detailed log
    on; the first version-26 record is logged in full and can be checked against the table.
14. **Does ABORT stop a batch that is still streaming?** (3.7) Low risk: Ember treats the band
    as busy after every ABORT either way.
15. **Does live heart rate lapse on a WHOOP 5.0 without a keep-alive?** (3.8) NOOP sends no
    periodic re-arm to a WHOOP 5.0 and reports live data working. Experiment: keep a screen with
    live heart rate open for 5 minutes and check that type-40 packets keep arriving between
    re-arms (the log has one line a minute).

The band alarm (3.11). Each of these is settled by the raw replies and events in the owner's
diagnostics log; until then Ember promises nothing beyond what the band answered.

16. **Does the alarm go off on the owner's WG50 at all, and with Safari closed and the phone
    away?** Experiment: set an alarm a few minutes ahead with a phone alarm as backup, close
    Safari, leave the phone in another room; note whether the band vibrates and for how long,
    and whether the next download brings events 57, 60 and 100 (with its cause). Do not test
    whether the alarm survives a reboot: Ember sends no reboot.
17. **The reply to SET_ALARM_TIME on firmware 50.41.1.0**: its revision and detail bytes, and
    whether a PENDING ever comes first. The first accepted alarm answers it.
18. **Byte 1 of the GET_ALARM_TIME reply**: slot or active flag. Read back before arming, after
    arming and after clearing; each raw reply is in the log.
19. **The DISABLE_ALARM reply on the owner's band** (expected: result 1, body `02`).
20. **The test buzz.** The PENDING reply, the final reply (detail 5 or 1) and the number of
    pulses felt. If the final reply carries detail 1 on a band that buzzed, Ember says "sent,
    but the band didn't confirm the buzz" where it could say "played", and the rule should take
    detail 1 as well.
21. **Events and charging.** Whether 56, 59, 60 and 100 arrive live or only in the next
    download, how late 56 comes, and whether the band still holds the alarm after a charge.

Steps (4.4).

22. **Does the count at offset 49 count steps on the owner's band, and how close is it?**
    Experiment: with the phone in a pocket, walk about 1,000 steps, download, and compare the
    phone's count with the day's (the log has a line "steps: band count for" after each download).

## 9. Sources

Read only; none of their code was run or copied. Byte layouts, numbers and checksums are facts;
the implementation and the test generator (`testdata/generate.py`) are written independently.
The owner log is not a repository: it is described in section 0, stays private, and nothing
from it (frames, identifiers, times, readings) is in this folder.

| Repository | Licence | Used for | Frames in `testdata/` |
|---|---|---|---|
| ryanbr/noop ("NOOP") | PolyForm Noncommercial 1.0.0 | WHOOP 5.0 and 4.0 handshake, history flow, real WHOOP 5.0 frames in its tests, timings; alarm documentation, detail codes, the one logged alarm wake on an MG (#864), the test buzz confirmed on hardware with its PENDING reply | none (only when the external test is pointed at the research files) |
| LeonardSEO/wearable5.0 | MIT | WHOOP 5.0 corpus statistics, data range, ring size, throughput, R-R unit, event schema; alarm request bodies read from the official Android app, and a capture of the official iOS app sending DISABLE_ALARM and REBOOT_STRAP | 15 synthetic fixtures (its three fixtures that originate in NOOP are left out) |
| OpenStrap/protocol, /edge, /analytics | AGPL-3.0 (earlier commits MIT) | enums, gates, hello map, acknowledgement policy, firmware reports; alarm and haptic enums, slot 0 refused on gen5, STOP_HAPTICS racing a buzz, late and repeated events | none |
| OpenStrap/research | MIT | WHOOP 4.0 official-app connect capture | yes, cited per frame |
| adidshaft/atria | MIT / Apache-2.0 | WHOOP 4.0 captures, acknowledged SET_CLOCK | yes, cited per frame |
| andyguzmaneth/whoop4-ble | MIT | WHOOP 4.0 frames; a WHOOP 4.0 GET_ALARM_TIME reply | yes, cited per frame |
| mihirsavadi/whoop-ble | none stated | bonding wall, Web Bluetooth attempt, live results on firmware 50.43.2.0 | none |
| jonahgeorge/whoomp and forks | none stated | WHOOP 4.0 over Web Bluetooth, enums | none |
| openwhoop (several forks, brennenawana/openwhoop among them) and bWanShiTong's write-up ("blog") | none stated | WHOOP 4.0 captures of the official app, record layouts; the GET_ADVERTISING_NAME reboot note (brennenawana); the WHOOP 5.0 alarm record and its test frame (upstream commit e53284c, 2026-03-08) | none |
| b-nnett/goose and forks | none stated | WHOOP 5.0 hello frame, candidate layouts; an alarm client and status names | none |
| tigercraft4/goose | PolyForm Noncommercial | its symbol dump of the official iOS app: alarm field names and status order | none |
| tigercraft4/my-whoop | none stated | a PacketLogger capture of the official iOS app on a real WHOOP 5.0: DISABLE_ALARM `02 01` and the band's reply | none |
| Asherlc/whoop-ble-swift | MIT | the `02 FF` reading of the Android app's early-wake flow (not used), alarm notes that cite NOOP | none |
| tohmsc/openvitals-public | none stated | WHOOP 4.0 alarm tests on hardware: readbacks, RUN_ALARM that STOP does not end, STOP_HAPTICS unsupported | none |
| cs-balazs/gowhoop | none stated | WHOOP 4.0 GET_ALARM_TIME reply layout | none |
| JakeP2400/whoof | MIT | alternative WHOOP 5.0 client (untested on hardware) | none |
| tanarchytan/whoop-rs | PolyForm Noncommercial (its `Cargo.toml`) | analysis rules | none |
| eugenehp/whoop-rs | Apache-2.0 | the alarm's haptic rules: repeat below 8, 30 to 120 s with repeat 7, and that only 30 s was ever captured | none |
| beacio SDK (ioswebble-sdk) | MIT | iPhone behaviour: notification buffering, the overflow event, stale handles after a reconnect | none |
| WebBluetoothCG/registries | W3C | GATT blocklist | none |

Vectors that may not be committed are still used: `external.test.ts` runs every research frame
(60 WHOOP 5.0, 175 WHOOP 4.0) through the envelope, the deframer and the decoders when
`EMBER_BAND_VECTORS` points at the research directory, and is skipped otherwise. No frame
captured from a real WHOOP 5.0 is under a licence that allows committing it, so the committed
WHOOP 5.0 vectors are built from the layouts above; agreement with real WHOOP 5.0 captures is
shown only by that external run.
