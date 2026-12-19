#!/usr/bin/env python3
"""Builds the JSON test vectors in this directory.

This is a second, independent statement of the wire format: it packs fields at FRAME offsets
with Python's struct module and computes checksums with its own routines (CRC-32 from zlib),
while the TypeScript under test reads INNER offsets. A slip in either shows up as a mismatch.

Usage (standard library only; run with -I):
    python3 -I generate.py OUT_DIR [--research DIR] [--golden FILE]

  --research DIR   directory holding whoop5-vectors.json / whoop4-vectors.json from the research
                   phase. Only frames the research scripts BUILT, and WHOOP 4.0 frames quoted from
                   repositories under a permissive licence, are copied (see PERMISSIVE below).
  --golden FILE    fixtures/golden.json from LeonardSEO/wearable5.0 (MIT). Only its synthetic
                   fixtures are copied; the three it re-publishes from a non-permissive project are not.

Without the optional inputs only the frames built here are written.
"""
import json
import struct
import sys
import zlib

SOF = 0xAA

# Repositories whose licence file allows copying, checked by hand. Key = source prefix used in the research file.
PERMISSIVE = {
    'atria': ('adidshaft/atria', 'MIT OR Apache-2.0'),
    'whoop4-ble': ('andyguzmaneth/whoop4-ble', 'MIT'),
    'openstrap-research': ('OpenStrap/research', 'MIT'),
}


def crc8(data):
    crc = 0
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = ((crc << 1) ^ 0x07) & 0xFF if crc & 0x80 else (crc << 1) & 0xFF
    return crc


def crc16_modbus(data):
    crc = 0xFFFF
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = (crc >> 1) ^ 0xA001 if crc & 1 else crc >> 1
    return crc


def crc32(data):
    return zlib.crc32(bytes(data)) & 0xFFFFFFFF


def finish5(raw, from_band=True):
    """Fills envelope bytes of a WHOOP 5.0 frame whose inner packet already sits at raw[8:-4]."""
    assert (len(raw) - 12) % 4 == 0 and len(raw) >= 16
    raw[0] = SOF
    raw[1] = 0x01
    struct.pack_into('<H', raw, 2, len(raw) - 8)
    raw[4], raw[5] = (0x01, 0x00) if from_band else (0x00, 0x01)
    struct.pack_into('<H', raw, 6, crc16_modbus(raw[0:6]))
    struct.pack_into('<I', raw, len(raw) - 4, crc32(raw[8:-4]))
    return bytes(raw)


def finish4(raw):
    """Fills envelope bytes of a WHOOP 4.0 frame whose inner packet already sits at raw[4:-4]."""
    assert len(raw) >= 11
    raw[0] = SOF
    struct.pack_into('<H', raw, 1, len(raw) - 4)
    raw[3] = crc8(raw[1:3])
    struct.pack_into('<I', raw, len(raw) - 4, crc32(raw[4:-4]))
    return bytes(raw)


def blank(generation, total):
    return bytearray(total), (8 if generation == 5 else 4)


def finish(generation, raw, from_band=True):
    return finish5(raw, from_band) if generation == 5 else finish4(raw)


UNIX = 1790000000  # 2026-09-21T14:13:20Z, used for every synthetic timestamp


def record_header(raw, base, version, flags, index, unix, subsec):
    raw[base] = 47
    raw[base + 1] = version
    raw[base + 2] = flags
    struct.pack_into('<IIH', raw, base + 3, index, unix, subsec)


def gen5_r18(index=1000, unix=UNIX, subsec=12345, hr=61, rr=(982, 990), rr_count=None, flags=0, baseline=(101, 111),
             amplitude=(30, 31), skin=3412, gravity=(0.1, -0.2, 0.97), state=0x20, spo2=97, total=124):
    raw, _ = blank(5, total)
    record_header(raw, 8, 18, 0x80, index, unix, subsec)
    if total >= 124:
        raw[22] = hr
        raw[23] = len(rr) if rr_count is None else rr_count
        for i, value in enumerate(rr[:4]):
            struct.pack_into('<H', raw, 24 + 2 * i, value)
        raw[33] = flags
        raw[36] = 141
        raw[37] = max(0, hr - 1)
        struct.pack_into('<f', raw, 41, 0.02)
        struct.pack_into('<fff', raw, 45, *gravity)
        struct.pack_into('<HH', raw, 57, 4321, 110)
        raw[63] = 1
        struct.pack_into('<hh', raw, 69, 331, 305)
        struct.pack_into('<H', raw, 73, skin)
        struct.pack_into('<HHH', raw, 75, 1792, 3073, 3074)
        raw[81] = state
        raw[82] = spo2
        raw[106], raw[107] = baseline
        raw[108], raw[109] = amplitude
    return finish5(raw)


def f32(value):
    return struct.unpack('<f', struct.pack('<f', value))[0]


def build_gen5():
    out = []

    def add(name, raw, expect, note=''):
        out.append({'name': name, 'hex': raw.hex(), 'note': note, 'expect': expect})

    add('r18_worn', gen5_r18(), {
        'kind': 'history', 'unknown': False, 'version': 18, 'layout': 'summary', 'index': 1000, 'unix': UNIX,
        'subsec': 12345, 'plausible': True, 'hrRaw': 61, 'rrRaw': [982, 990], 'hr': 61, 'rr': [982, 990],
        'accel': [f32(0.1), f32(-0.2), f32(0.97)], 'hasSample': True, 'worn': True, 'skinTempC': 34.12,
        'skinTempRaw': 3412, 'auxTemp1C': 33.1, 'auxTemp2C': 30.5, 'spo2Raw': 97, 'spo2Candidate': 97,
        'stepCounter': 4321, 'cadence': 110, 'activity': 1, 'bandState': 'sleep', 'statusWords': [1792, 3073, 3074],
        'opticalBaseline': [101, 111], 'opticalAmplitude': [30, 31], 'signalFlags': 0, 'hrQualityFlags': 141,
        'hrAlt': 60, 'dynamicAccelG': f32(0.02), 'rejectedFields': []},
        'WHOOP 5.0 v18 summary record, worn, asleep, SpO2 byte in the percent range')
    add('r18_off_wrist_baselines', gen5_r18(hr=0, rr=(), baseline=(0, 0), amplitude=(128, 128), skin=2247, state=0, spo2=0), {
        'kind': 'history', 'unknown': False, 'hrRaw': 0, 'hr': 0, 'rr': [], 'worn': False, 'skinTempC': 22.47,
        'spo2Candidate': None, 'bandState': 'wake', 'opticalBaseline': [0, 0], 'opticalAmplitude': [128, 128],
        'rejectedFields': []},
        'off the wrist: heart rate 0, both optical baselines 0, off-wrist bit clear (as in the one real off-wrist record)')
    add('r18_off_wrist_bit', gen5_r18(hr=0, rr=(), flags=0x10), {
        'kind': 'history', 'hr': 0, 'worn': False, 'signalFlags': 16, 'rejectedFields': []},
        'off the wrist by the band\'s own bit only')
    add('r18_rr_gate', gen5_r18(hr=70, rr=(150, 800, 3000)), {
        'kind': 'history', 'hrRaw': 70, 'hr': 70, 'rrRaw': [150, 800, 3000], 'rr': [800], 'rejectedFields': ['rr', 'rr']},
        'intervals outside 200..2500 ms are dropped and reported')
    add('r18_rr_count_gate', gen5_r18(hr=70, rr=(800, 810, 820, 830), rr_count=5), {
        'kind': 'history', 'hr': 70, 'rrRaw': [], 'rr': [], 'rejectedFields': ['rrCount']},
        'a record claiming more than 4 intervals is given none')
    add('r18_hr_gate', gen5_r18(hr=240, rr=(800,)), {
        'kind': 'history', 'hrRaw': 240, 'hr': 0, 'rr': [], 'hasSample': True, 'rejectedFields': ['hr']},
        'heart rate outside 25..230 becomes 0 and its intervals are not kept')
    add('r18_clock_lost', gen5_r18(unix=31773515), {
        'kind': 'history', 'unknown': False, 'unix': 31773515, 'plausible': False, 'hasSample': False, 'hrRaw': 61,
        'rejectedFields': ['timestamp']},
        'timestamp from a band whose clock was lost (1971): decoded, but no BandSample')
    add('r18_bad_gravity', gen5_r18(gravity=(float('nan'), 0.0, 1.0)), {
        'kind': 'history', 'hr': 61, 'accel': None, 'hasSample': True, 'rejectedFields': ['accel']},
        'a non-finite gravity component: no acceleration, nothing non-finite escapes')
    add('r18_skin_gate', gen5_r18(skin=6000), {
        'kind': 'history', 'skinTempRaw': 6000, 'skinTempC': None, 'rejectedFields': ['skinTemp']},
        'skin temperature outside 5..45 deg C is not reported')
    add('r18_spo2_status_code', gen5_r18(spo2=160), {'kind': 'history', 'spo2Raw': 160, 'spo2Candidate': None},
        'SpO2 byte holding a status code')
    add('r18_truncated', gen5_r18(total=72), {
        'kind': 'history', 'unknown': True, 'version': 18, 'why': 'length', 'length': 60, 'unix': UNIX},
        'version 18 but far too short for the layout')

    # v20 raw optical, 2140 bytes: five 422-byte blocks from frame offset 26
    raw, _ = blank(5, 2140)
    record_header(raw, 8, 20, 0x81, 2000, UNIX + 1, 100)
    counts = [25, 0, 0, 25, 25]
    for n, count in enumerate(counts):
        base = 26 + n * 422
        raw[base] = count
        for i in range(count):
            struct.pack_into('<i', raw, base + 21 + 4 * i, 118000 + 100 * n + i)
            struct.pack_into('<i', raw, base + 221 + 4 * i, -22000 - 100 * n - i)
    add('r20_raw_optical', finish5(raw), {
        'kind': 'history', 'unknown': False, 'version': 20, 'layout': 'raw-optical', 'index': 2000, 'unix': UNIX + 1,
        'hasSample': False, 'blockCounts': counts, 'block0A5': [118000, 118001, 118002, 118003, 118004],
        'block0B5': [-22000, -22001, -22002, -22003, -22004], 'block4ALast': 118424, 'block4BLast': -22424},
        'WHOOP 5.0 v20 raw optical record, blocks 0, 3 and 4 active')

    # v21 motion, 1244 bytes
    raw, _ = blank(5, 1244)
    record_header(raw, 8, 21, 0x00, 2001, UNIX + 2, 200)
    struct.pack_into('<H', raw, 24, 100)
    struct.pack_into('<H', raw, 630, 100)
    for i in range(100):
        struct.pack_into('<h', raw, 28 + 2 * i, 100 + i)
        struct.pack_into('<h', raw, 228 + 2 * i, -200 - i)
        struct.pack_into('<h', raw, 428 + 2 * i, 4096 - i)
        struct.pack_into('<h', raw, 640 + 2 * i, 400 + i)
        struct.pack_into('<h', raw, 840 + 2 * i, -500 - i)
        struct.pack_into('<h', raw, 1040 + 2 * i, 600 + i)
    add('r21_motion', finish5(raw), {
        'kind': 'history', 'unknown': False, 'version': 21, 'layout': 'motion', 'index': 2001, 'hasSample': False,
        'accelCount': 100, 'gyroCount': 100, 'accelX5': [100, 101, 102, 103, 104], 'accelY5': [-200, -201, -202, -203, -204],
        'accelZ5': [4096, 4095, 4094, 4093, 4092], 'gyroX5': [400, 401, 402, 403, 404],
        'gyroY5': [-500, -501, -502, -503, -504], 'gyroZ5': [600, 601, 602, 603, 604], 'accelXLast': 199, 'gyroZLast': 699},
        'WHOOP 5.0 v21 motion record, 100 samples per axis')

    # v22 research, 188 bytes
    raw, _ = blank(5, 188)
    record_header(raw, 8, 22, 0x00, 2002, UNIX + 3, 300)
    raw[21] = 3
    raw[22] = 4
    add('r22_research', finish5(raw), {
        'kind': 'history', 'unknown': False, 'version': 22, 'layout': 'research', 'researchTag': 3, 'hasSample': False},
        'WHOOP 5.0 v22 research record: labelled only')

    # v26 optical burst, 88 bytes
    raw, _ = blank(5, 88)
    record_header(raw, 8, 26, 0x00, 2003, UNIX + 4, 400)
    struct.pack_into('<H', raw, 21, 9)
    struct.pack_into('<I', raw, 23, 378307)
    deltas = [-1432, -1332, 5, -3, 32767, -32768] + [1] * 18
    for i, delta in enumerate(deltas):
        struct.pack_into('<h', raw, 27 + 2 * i, delta)
    samples = [378307]
    for delta in deltas:
        samples.append(samples[-1] + delta)
    add('r26_optical_burst', finish5(raw), {
        'kind': 'history', 'unknown': False, 'version': 26, 'layout': 'optical-burst', 'burstCounter': 9,
        'opticalSamples': samples, 'hasSample': False},
        'WHOOP 5.0 v26 optical burst: first sample plus 24 differences')

    for version in (16, 24, 25, 99):
        raw, _ = blank(5, 124)
        record_header(raw, 8, version, 0, 3000 + version, UNIX + 5, 0)
        add('history_v%d_unknown' % version, finish5(raw), {
            'kind': 'history', 'unknown': True, 'version': version, 'why': 'version', 'length': 112, 'index': 3000 + version,
            'unix': UNIX + 5}, 'no layout is known for this version on WHOOP 5.0: must not throw')

    # REALTIME_DATA, 32 bytes
    raw, _ = blank(5, 32)
    raw[8], raw[9] = 40, 2
    struct.pack_into('<IH', raw, 10, UNIX + 6, 18350)
    raw[16], raw[17] = 98, 2
    struct.pack_into('<HH', raw, 18, 603, 587)
    add('realtime', finish5(raw), {
        'kind': 'realtime', 'unix': UNIX + 6, 'subsec': 18350, 'hrRaw': 98, 'rrRaw': [603, 587], 'hr': 98, 'rr': [603, 587],
        'hasSample': True, 'rejectedFields': []}, 'live heart-rate packet')

    def event(name, event_id, payload=b'', unix=UNIX + 7, note=''):
        size = 12 + len(payload)
        size += (-size) % 4
        raw, _ = blank(5, 8 + size + 4)
        raw[8], raw[9] = 48, 5
        struct.pack_into('<HIHH', raw, 10, event_id, unix, 777, len(payload))
        raw[20:20 + len(payload)] = payload
        return name, finish5(raw), note

    battery_payload = struct.pack('<BII', 2, 873, 4012) + bytes([0, 1]) + bytes(9)
    for name, event_id, event_name in (('wrist_on', 9, 'WRIST_ON'), ('wrist_off', 10, 'WRIST_OFF'),
                                      ('charging_on', 7, 'CHARGING_ON'), ('charging_off', 8, 'CHARGING_OFF'),
                                      ('double_tap', 14, 'DOUBLE_TAP'), ('rtc_lost', 13, 'RTC_LOST'),
                                      ('set_rtc', 16, 'SET_RTC'), ('realtime_hr_on', 33, 'BLE_REALTIME_HR_ON'),
                                      ('unnamed_200', 200, 'EVENT_200')):
        n, frame, note = event('event_' + name, event_id)
        add(n, frame, {'kind': 'event', 'eventId': event_id, 'eventName': event_name, 'unix': UNIX + 7, 'subsec': 777,
                       'plausible': True, 'payloadLength': 0}, 'event with an empty payload')
    n, frame, note = event('event_battery', 3, battery_payload)
    add(n, frame, {'kind': 'event', 'eventId': 3, 'eventName': 'BATTERY_LEVEL', 'payloadLength': 20, 'batteryPercent': 87.3,
                   'millivolts': 4012, 'charging': True}, 'battery event: 87.3 %, 4012 mV, charging')
    n, frame, note = event('event_clock_lost', 33, unix=31773515)
    add(n, frame, {'kind': 'event', 'eventId': 33, 'unix': 31773515, 'plausible': False}, 'event stamped by a lost clock')

    def metadata(meta_type, total, token=None, count=0, packet_type=49):
        raw, _ = blank(5, total)
        raw[8], raw[9], raw[10] = packet_type, 7, meta_type
        if total >= 36:
            struct.pack_into('<IHI', raw, 11, UNIX + 8, 999, count)
            if token is not None:
                raw[21:29] = token
        return finish5(raw)

    token = bytes.fromhex('41b6010010000000')
    add('history_start', metadata(1, 52), {'kind': 'metadata', 'meta': 'start', 'unix': UNIX + 8}, 'HISTORY_START')
    add('history_end', metadata(2, 36, token, 61), {
        'kind': 'metadata', 'meta': 'end', 'unix': UNIX + 8, 'subsec': 999, 'token': token.hex(), 'trimPage': 112193,
        'wrapWord': 16, 'packetCount': 61, 'tokenRefused': False}, 'HISTORY_END with the token an acknowledgement must echo')
    add('history_end_type56', metadata(2, 36, token, 61, packet_type=56), {
        'kind': 'metadata', 'meta': 'end', 'token': token.hex()}, 'type 56 is treated as METADATA')
    add('history_end_erase_token', metadata(2, 36, bytes.fromhex('fefefefefefefefe'), 0), {
        'kind': 'metadata', 'meta': 'end', 'tokenRefused': True}, 'a token made of the erase sentinel must be flagged')
    add('history_end_short', metadata(2, 24), {'kind': 'metadata', 'meta': 'unknown'}, 'HISTORY_END without room for a token')
    add('history_complete', metadata(3, 36), {'kind': 'metadata', 'meta': 'complete', 'unix': UNIX + 8}, 'HISTORY_COMPLETE')
    add('history_complete_short', metadata(3, 16), {'kind': 'metadata', 'meta': 'complete', 'unix': None},
        'HISTORY_COMPLETE in its 16-byte form')
    add('metadata_type9', metadata(9, 36), {'kind': 'metadata', 'meta': 'unknown'}, 'unknown metadata type')

    def response(cmd, origin, result, body=b''):
        size = 5 + len(body)
        size += (-size) % 4
        raw, _ = blank(5, 8 + size + 4)
        raw[8], raw[9], raw[10], raw[11], raw[12] = 36, 0x93, cmd, origin, result
        raw[13:13 + len(body)] = body
        return finish5(raw)

    add('reply_clock_11', response(11, 9, 1, struct.pack('<II', UNIX + 9, 16384)), {
        'kind': 'response', 'cmd': 11, 'originSeq': 9, 'result': 'success', 'clockUnix': UNIX + 9, 'clockSubsec': 16384,
        'clockPlausible': True}, 'GET_CLOCK (11) reply: u32 seconds, u32 sub-seconds')
    add('reply_clock_11_lost', response(11, 9, 1, struct.pack('<II', 32217834, 3408)), {
        'kind': 'response', 'clockUnix': 32217834, 'clockPlausible': False}, 'GET_CLOCK reply from a band whose clock was lost')
    add('reply_clock_147', response(147, 10, 1, struct.pack('<BIH', 1, UNIX + 9, 100)), {
        'kind': 'response', 'cmd': 147, 'originSeq': 10, 'clockUnix': UNIX + 9, 'clockSubsec': 100},
        'GET_CLOCK (147) reply: revision, u32 seconds, u16 sub-seconds')
    add('reply_battery', response(26, 2, 1, struct.pack('<I', 47)), {
        'kind': 'response', 'cmd': 26, 'originSeq': 2, 'result': 'success', 'batteryPercent': 47, 'batteryRaw': 47},
        'GET_BATTERY_LEVEL reply: whole percent')
    add('reply_battery_failure', response(26, 2, 0, bytes(4)), {
        'kind': 'response', 'result': 'failure', 'batteryPercent': None}, 'a failed command decodes no value')
    add('reply_unsupported', response(7, 3, 3), {'kind': 'response', 'cmd': 7, 'result': 'unsupported'},
        'a command this firmware does not have')
    add('reply_data_range_pending', response(34, 4, 2), {
        'kind': 'response', 'cmd': 34, 'originSeq': 4, 'result': 'pending', 'pagesBehind': None},
        'GET_DATA_RANGE first answers PENDING with no body')
    words = [113024, 112474, 112968, 112474, 16, 131072, 7130, 1958670, UNIX - 2000000, 100, UNIX - 5000, 200,
             UNIX - 5000, 300, UNIX - 60, 400]
    add('reply_data_range', response(34, 4, 1, bytes([1]) + struct.pack('<16I', *words)), {
        'kind': 'response', 'cmd': 34, 'result': 'success', 'readPage': 112474, 'writePage': 112968, 'trimPage': 112474,
        'wrapCount': 16, 'capacityPages': 131072, 'pagesBehind': 494, 'oldestUnix': UNIX - 2000000, 'newestUnix': UNIX - 60},
        'GET_DATA_RANGE final 65-byte body')
    words[1], words[2], words[3] = 131000, 30, 131000
    words[8] = 0
    words[14] = 0xFFFFFFFF
    add('reply_data_range_wrapped', response(34, 4, 1, bytes([1]) + struct.pack('<16I', *words)), {
        'kind': 'response', 'pagesBehind': 102, 'oldestUnix': None, 'newestUnix': None},
        'write page has wrapped past trim; clock words hold "no time" sentinels')
    hello = bytearray(107)
    hello[0] = 1
    struct.pack_into('<I', hello, 1, 873)
    hello[5] = 1
    struct.pack_into('<II', hello, 6, UNIX + 10, 16384)
    hello[14:24] = b'5AGTEST001'
    hello[25:49] = bytes([0xEE]) * 24  # stands in for key material; must never be decoded as text
    hello[49:79] = bytes([0xDD]) * 30
    hello[91], hello[92], hello[93] = 50, 42, 1
    hello[101], hello[102] = 1, 1
    add('reply_hello', response(145, 1, 1, bytes(hello)), {
        'kind': 'response', 'cmd': 145, 'originSeq': 1, 'result': 'success', 'batteryPercent': 87.3, 'charging': True,
        'clockUnix': UNIX + 10, 'clockPlausible': True, 'serial': '5AGTEST001', 'firmware': '50.42.1.0',
        'hrBroadcast': True, 'wristOn': True}, 'GET_HELLO final reply (made-up serial)')
    add('reply_hello_pending', response(145, 1, 2), {'kind': 'response', 'cmd': 145, 'result': 'pending', 'serial': None},
        'GET_HELLO may first answer PENDING')
    name = b'WHOOP 5AGTEST001\x00'
    add('reply_advertising_name', response(141, 12, 1, bytes([1, len(name)]) + name), {
        'kind': 'response', 'cmd': 141, 'advertisingName': 'WHOOP 5AGTEST001'},
        'GET_ADVERTISING_NAME reply in the shape seen on WHOOP 4.0 (assumed for 5.0)')

    text = b'\x01146552119: BLE_CMD: Command Send Historical Data\n\x00'
    size = 12 + len(text)
    size += (-size) % 4
    raw, _ = blank(5, 8 + size + 4)
    raw[8], raw[9] = 50, 172
    struct.pack_into('<HIHH', raw, 10, 2, UNIX + 11, 29491, len(text))
    raw[20:20 + len(text)] = text
    add('console', finish5(raw), {'kind': 'console', 'text': '146552119: BLE_CMD: Command Send Historical Data\n'},
        'console log chunk')

    raw, _ = blank(5, 20)
    raw[8], raw[9], raw[10] = 43, 1, 17
    add('other_type43', finish5(raw), {'kind': 'other'}, 'a packet type this module does not decode')
    raw, _ = blank(5, 16)
    raw[8], raw[9] = 48, 1
    add('event_too_short', finish5(raw), {'kind': 'malformed'}, 'an event too short for its fixed fields')
    return out


def build_gen4():
    out = []

    def add(name, raw, expect, note=''):
        out.append({'name': name, 'hex': raw.hex(), 'note': note, 'expect': expect})

    def summary(version, total, hr=62, rr=(968,), unix=UNIX, skin_contact=70, gravity=(-0.34, 0.21, 0.96)):
        raw, _ = blank(4, total)
        record_header(raw, 4, version, 5, 636811, unix, 15584)
        raw[21] = hr
        raw[22] = len(rr)
        for i, value in enumerate(rr[:4]):
            struct.pack_into('<H', raw, 23 + 2 * i, value)
        struct.pack_into('<HH', raw, 33, 28153, 255)
        struct.pack_into('<fff', raw, 40, *gravity)
        raw[55] = skin_contact
        struct.pack_into('<fff', raw, 56, 0.01, -0.02, 1.0)
        struct.pack_into('<HHHHHHHH', raw, 68, 485, 582, 930, 12, 40, 41, 77, 3)
        return finish4(raw)

    for version, total in ((12, 96), (24, 104)):
        add('v%d_summary' % version, summary(version, total), {
            'kind': 'history', 'unknown': False, 'version': version, 'layout': 'summary', 'index': 636811, 'unix': UNIX,
            'subsec': 15584, 'hrRaw': 62, 'rrRaw': [968], 'hr': 62, 'rr': [968], 'hasSample': True,
            'accel': [f32(-0.34), f32(0.21), f32(0.96)], 'worn': True, 'ppgGreen': 28153, 'ppgRedIr': 255,
            'skinContact': 70, 'gravity2': [f32(0.01), f32(-0.02), f32(1.0)], 'spo2Red': 485, 'spo2Ir': 582,
            'skinTempRaw': 930, 'skinTempC': None, 'ambient': 12, 'ledDrive': [40, 41], 'respRaw': 77, 'signalQuality': 3,
            'rejectedFields': []}, 'WHOOP 4.0 v%d summary record' % version)
    add('v24_off_wrist', summary(24, 104, hr=0, rr=(), skin_contact=0), {
        'kind': 'history', 'hr': 0, 'rr': [], 'worn': False, 'skinContact': 0}, 'off the wrist')
    add('v24_clock_lost', summary(24, 104, unix=31773515), {
        'kind': 'history', 'unknown': False, 'plausible': False, 'hasSample': False, 'rejectedFields': ['timestamp']},
        'record stamped by a lost clock')

    raw, _ = blank(4, 1928)
    record_header(raw, 4, 10, 41, 14098544, UNIX + 1, 24760)
    raw[21], raw[22] = 62, 1
    struct.pack_into('<H', raw, 23, 837)
    for i in range(100):
        struct.pack_into('<h', raw, 89 + 2 * i, 2048 + (i % 2))
        struct.pack_into('<h', raw, 289 + 2 * i, -1024)
        struct.pack_into('<h', raw, 489 + 2 * i, 3276 + i)
        struct.pack_into('<h', raw, 692 + 2 * i, 10 + i)
        struct.pack_into('<h', raw, 892 + 2 * i, -20 - i)
        struct.pack_into('<h', raw, 1092 + 2 * i, 30 + i)
    add('v10_motion', finish4(raw), {
        'kind': 'history', 'unknown': False, 'version': 10, 'layout': 'motion', 'index': 14098544, 'hrRaw': 62, 'hr': 62,
        'rr': [837], 'hasSample': True, 'accel': [2048.5 / 4096, -0.25, 3325.5 / 4096], 'accelCount': 100, 'gyroCount': 100,
        'accelX5': [2048, 2049, 2048, 2049, 2048], 'accelZ5': [3276, 3277, 3278, 3279, 3280],
        'gyroX5': [10, 11, 12, 13, 14], 'gyroZ5': [30, 31, 32, 33, 34], 'gyroZLast': 129},
        'WHOOP 4.0 v10 record with 100 Hz motion; acceleration = mean of the 100 samples / 4096')

    raw, _ = blank(4, 84)
    record_header(raw, 4, 25, 0, 26624, UNIX + 2, 17184)
    struct.pack_into('<i', raw, 19, 250000)
    deltas = [10, -20, 30] + [0] * 21
    for i, delta in enumerate(deltas):
        struct.pack_into('<h', raw, 23 + 2 * i, delta)
    add('v25_optical_burst', finish4(raw), {
        'kind': 'history', 'unknown': False, 'version': 25, 'layout': 'optical-burst', 'hasSample': False,
        'opticalSamples': [250000, 250010, 249990] + [250020] * 22, 'burstCounter': None},
        'WHOOP 4.0 v25 optical burst: no heart rate')

    for version in (7, 9, 18):
        raw, _ = blank(4, 96)
        record_header(raw, 4, version, 0, 500 + version, UNIX + 3, 0)
        add('v%d_unknown' % version, finish4(raw), {
            'kind': 'history', 'unknown': True, 'version': version, 'why': 'version', 'length': 88},
            'no committed layout for this version on WHOOP 4.0: must not throw')

    raw, _ = blank(4, 28)
    raw[4], raw[5] = 40, 173
    struct.pack_into('<IH', raw, 6, UNIX + 4, 26096)
    raw[12], raw[13] = 66, 1
    struct.pack_into('<H', raw, 14, 909)
    add('realtime', finish4(raw), {
        'kind': 'realtime', 'unix': UNIX + 4, 'subsec': 26096, 'hrRaw': 66, 'rrRaw': [909], 'hr': 66, 'rr': [909],
        'hasSample': True}, 'live heart-rate packet')

    payload = struct.pack('<BII', 2, 233, 3817) + bytes([1, 0]) + bytes(9)
    raw, _ = blank(4, 4 + 12 + 20 + 4)
    raw[4], raw[5] = 48, 0xB0
    struct.pack_into('<HIHH', raw, 6, 3, UNIX + 5, 8080, 20)
    raw[16:36] = payload
    add('event_battery', finish4(raw), {
        'kind': 'event', 'eventId': 3, 'eventName': 'BATTERY_LEVEL', 'unix': UNIX + 5, 'subsec': 8080, 'payloadLength': 20,
        'batteryPercent': 23.3, 'millivolts': 3817, 'charging': False}, 'battery event')
    raw, _ = blank(4, 20)
    raw[4], raw[5] = 48, 0x7E
    struct.pack_into('<HIHH', raw, 6, 9, UNIX + 5, 23912, 0)
    add('event_wrist_on', finish4(raw), {'kind': 'event', 'eventId': 9, 'eventName': 'WRIST_ON', 'payloadLength': 0}, 'wrist on')

    token = bytes.fromhex('227300001a000000')
    raw, _ = blank(4, 32)
    raw[4], raw[5], raw[6] = 49, 0x16, 2
    struct.pack_into('<IHI', raw, 7, UNIX + 6, 8624, 75)
    raw[17:25] = token
    add('history_end', finish4(raw), {
        'kind': 'metadata', 'meta': 'end', 'unix': UNIX + 6, 'token': token.hex(), 'trimPage': 0x7322, 'wrapWord': 26,
        'packetCount': 75, 'tokenRefused': False}, 'HISTORY_END')
    raw, _ = blank(4, 48)
    raw[4], raw[5], raw[6] = 49, 0x15, 1
    struct.pack_into('<IH', raw, 7, UNIX + 6, 100)
    add('history_start', finish4(raw), {'kind': 'metadata', 'meta': 'start'}, 'HISTORY_START')
    raw, _ = blank(4, 32)
    raw[4], raw[5], raw[6] = 49, 0x17, 3
    struct.pack_into('<IH', raw, 7, UNIX + 6, 100)
    add('history_complete', finish4(raw), {'kind': 'metadata', 'meta': 'complete'}, 'HISTORY_COMPLETE')

    def response(cmd, origin, result, body=b''):
        size = 5 + len(body)
        size += (-size) % 4
        raw, _ = blank(4, 4 + size + 4)
        raw[4], raw[5], raw[6], raw[7], raw[8] = 36, 0x7D, cmd, origin, result
        raw[9:9 + len(body)] = body
        return finish4(raw)

    add('reply_clock', response(11, 1, 1, struct.pack('<II', UNIX + 7, 3408)), {
        'kind': 'response', 'cmd': 11, 'originSeq': 1, 'result': 'success', 'clockUnix': UNIX + 7, 'clockSubsec': 3408,
        'clockPlausible': True}, 'GET_CLOCK reply')
    add('reply_battery', response(26, 2, 1, struct.pack('<H', 698)), {
        'kind': 'response', 'cmd': 26, 'batteryPercent': 69.8, 'batteryRaw': 698}, 'GET_BATTERY_LEVEL reply: tenths of a percent')
    hello = bytearray(131)
    hello[0] = 4
    struct.pack_into('<I', hello, 1, 698)
    struct.pack_into('<II', hello, 6, UNIX + 8, 26784)
    hello[14:23] = b'4CTEST001'
    hello[24:78] = b'f' * 54  # stands in for the signature text that follows the serial on a real band
    add('reply_hello', response(35, 10, 1, bytes(hello)), {
        'kind': 'response', 'cmd': 35, 'originSeq': 10, 'batteryPercent': 69.8, 'charging': False, 'clockUnix': UNIX + 8,
        'serial': '4CTEST001', 'firmware': None, 'hrBroadcast': None}, 'GET_HELLO_HARVARD reply (made-up serial)')
    version = bytes([1]) + struct.pack('<8I', 41, 16, 6, 0, 17, 2, 2, 0) + bytes(40)
    add('reply_version', response(7, 10, 1, version), {
        'kind': 'response', 'cmd': 7, 'harvard': '41.16.6.0', 'boylston': '17.2.2.0'}, 'REPORT_VERSION_INFO reply')
    name = b'WHOOP 4CTEST001\x00'
    add('reply_advertising_name', response(76, 1, 1, bytes([1, len(name)]) + name), {
        'kind': 'response', 'cmd': 76, 'advertisingName': 'WHOOP 4CTEST001'}, 'GET_ADVERTISING_NAME_HARVARD reply')
    return out


def reference_deframe(generation, notifications, max_total):
    """Plain reassembler used only to compute the expected frames and resync counts."""
    header = 8 if generation == 5 else 4
    minimum = 16 if generation == 5 else 11
    buf = bytearray()
    frames, resyncs = [], 0
    for chunk in notifications:
        buf += chunk
        while True:
            i = buf.find(bytes([SOF]))
            if i < 0:
                buf.clear()
                break
            del buf[:i]
            if len(buf) < header:
                break
            if generation == 5:
                total = struct.unpack_from('<H', buf, 2)[0] + 8
                ok = crc16_modbus(buf[0:6]) == struct.unpack_from('<H', buf, 6)[0] and buf[1] == 1
            else:
                total = struct.unpack_from('<H', buf, 1)[0] + 4
                ok = crc8(buf[1:3]) == buf[3]
            if not ok or total < minimum or total > max_total:
                resyncs += 1
                del buf[:1]
                continue
            if len(buf) < total:
                break
            if crc32(buf[header:total - 4]) == struct.unpack_from('<I', buf, total - 4)[0]:
                frames.append(bytes(buf[:total]))
                del buf[:total]
            else:
                resyncs += 1
                del buf[:1]
    return frames, resyncs


def chunks(data, size):
    return [data[i:i + size] for i in range(0, len(data), size)]


def build_reassembly(gen5, gen4):
    by5 = {f['name']: bytes.fromhex(f['hex']) for f in gen5}
    by4 = {f['name']: bytes.fromhex(f['hex']) for f in gen4}
    cases = []

    def add(generation, name, notifications, note):
        max_total = 8192 if generation == 5 else 4096
        frames, resyncs = reference_deframe(generation, notifications, max_total)
        cases.append({'name': name, 'generation': 'whoop5' if generation == 5 else 'whoop4', 'note': note,
                      'notifications': [n.hex() for n in notifications], 'expectedFrames': [f.hex() for f in frames],
                      'expectedResyncs': resyncs})
        return frames

    for generation, table, a, b, c in ((5, by5, 'r18_worn', 'history_end', 'realtime'),
                                       (4, by4, 'v24_summary', 'history_end', 'realtime')):
        fa, fb, fc = table[a], table[b], table[c]
        g = 'gen%d_' % generation
        assert add(generation, g + 'one_frame_20_byte_notifications', chunks(fa, 20), 'a record split at the default MTU') == [fa]
        assert add(generation, g + 'large_notifications_next_frame_appended', chunks(fa + fb + fc, 244),
                   'negotiated MTU: the end of one frame and the start of the next share a notification') == [fa, fb, fc]
        assert add(generation, g + 'two_frames_one_notification', [fb + fc], 'two frames back to back') == [fb, fc]
        assert add(generation, g + 'one_byte_at_a_time', [bytes([x]) for x in fb + fc], 'worst-case chunking') == [fb, fc]
        assert add(generation, g + 'leading_garbage', [bytes.fromhex('0011223344') + fb], 'bytes before the start byte are dropped') == [fb]
        assert add(generation, g + 'zero_padding_between_frames', [fb + bytes(7) + fc], 'idle zero bytes between frames') == [fb, fc]
        assert add(generation, g + 'split_inside_header', [fb[:3], fb[3:]], 'the header itself arrives in two pieces') == [fb]
        bad_header = bytearray(fa)
        bad_header[2] ^= 0x04
        assert add(generation, g + 'corrupt_header_then_good', [bytes(bad_header) + fb], 'a damaged length field must not swallow the next frame') == [fb]
        bad_body = bytearray(fa)
        bad_body[30] ^= 0x01
        assert add(generation, g + 'corrupt_body_then_good', [bytes(bad_body) + fb], 'a damaged record is not delivered; the next frame is') == [fb]
        pieces = chunks(fa, 20)
        lost = pieces[:2] + pieces[3:] + chunks(fb + fc, 20)
        assert add(generation, g + 'lost_notification', lost, 'one notification of a record never arrives; later frames still come through') == [fb, fc]
        assert add(generation, g + 'frame_inside_garbage', [bytes([0xAA, 0x55, 0xAA]) + fb + bytes([0xAA])], 'stray start bytes around a frame') == [fb]
        oversize = bytearray(8 if generation == 5 else 4)
        if generation == 5:
            oversize[0], oversize[1] = SOF, 1
            struct.pack_into('<H', oversize, 2, 0xFFF0)
            oversize[4], oversize[5] = 1, 0
            struct.pack_into('<H', oversize, 6, crc16_modbus(oversize[0:6]))
        else:
            oversize[0] = SOF
            struct.pack_into('<H', oversize, 1, 0xFFF0)
            oversize[3] = crc8(oversize[1:3])
        assert add(generation, g + 'oversize_length_claim', [bytes(oversize) + fb], 'a valid header claiming an impossible length is skipped') == [fb]

    # WHOOP 4.0 only: the 8-bit header check lets garbage look like a header one time in 256.
    false_header = bytes([SOF, 0x10, 0x00, crc8(bytes([0x10, 0x00]))])
    assert add(4, 'gen4_false_header_in_garbage', [false_header + by4['history_end'] + by4['realtime']],
               'garbage that passes the header check delays, but does not lose, the frames behind it') == [by4['history_end'], by4['realtime']]
    # WHOOP 5.0 only: a header of another format with a valid CRC-16.
    other = bytearray(8)
    other[0], other[1] = SOF, 2
    struct.pack_into('<H', other, 2, 8)
    other[4], other[5] = 1, 0
    struct.pack_into('<H', other, 6, crc16_modbus(other[0:6]))
    assert add(5, 'gen5_unknown_format_then_good', [bytes(other) + bytes(8) + by5['history_end']],
               'format byte 2 is not decoded; the next format-1 frame is') == [by5['history_end']]
    return cases


def build_checksums():
    check = b'123456789'
    cases = [
        {'algorithm': 'crc8', 'input': check.hex(), 'expected': crc8(check), 'note': 'catalogue check value for CRC-8 (poly 0x07): 0xF4'},
        {'algorithm': 'crc16Modbus', 'input': check.hex(), 'expected': crc16_modbus(check), 'note': 'catalogue check value for CRC-16/MODBUS: 0x4B37'},
        {'algorithm': 'crc32', 'input': check.hex(), 'expected': crc32(check), 'note': 'catalogue check value for CRC-32/ISO-HDLC: 0xCBF43926'},
        {'algorithm': 'crc8', 'input': '', 'expected': crc8(b''), 'note': 'empty input'},
        {'algorithm': 'crc16Modbus', 'input': '', 'expected': crc16_modbus(b''), 'note': 'empty input: 0xFFFF'},
        {'algorithm': 'crc32', 'input': '', 'expected': crc32(b''), 'note': 'empty input: 0'},
    ]
    assert cases[0]['expected'] == 0xF4 and cases[1]['expected'] == 0x4B37 and cases[2]['expected'] == 0xCBF43926
    for length in (7, 8, 12, 16, 24, 28, 36, 92, 100, 1924):
        data = struct.pack('<H', length)
        cases.append({'algorithm': 'crc8', 'input': data.hex(), 'expected': crc8(data), 'note': 'WHOOP 4.0 length field %d' % length})
    for declared, direction in ((8, (0, 1)), (16, (0, 1)), (28, (1, 0)), (116, (1, 0)), (2132, (1, 0))):
        data = bytes([SOF, 1]) + struct.pack('<H', declared) + bytes(direction)
        cases.append({'algorithm': 'crc16Modbus', 'input': data.hex(), 'expected': crc16_modbus(data),
                      'note': 'WHOOP 5.0 header, declared length %d' % declared})
    for inner in ('23019101', '23001701' + '41b6010010000000', '2300160' + '0'):
        data = bytes.fromhex(inner)
        cases.append({'algorithm': 'crc32', 'input': inner, 'expected': crc32(data), 'note': 'inner packet of a command'})
    return cases


def copy_research(directory):
    """Frames the research scripts built, plus WHOOP 4.0 frames quoted from permissive repositories."""
    built5, built4, permissive4 = [], [], []
    with open(directory + '/whoop5-vectors.json') as handle:
        for frame in json.load(handle)['frames']:
            if frame['description'].startswith('BUILT'):
                decoded = frame.get('decoded') or {}
                built5.append({'hex': frame['hex'], 'note': frame['description'],
                               'expect': {'kind': 'command', 'cmd': decoded.get('opcode'), 'seq': decoded.get('seq')}})
    with open(directory + '/whoop4-vectors.json') as handle:
        for frame in json.load(handle)['frames']:
            source = frame['source']
            decoded = frame.get('decoded') or {}
            if source.startswith('computed'):
                built4.append({'hex': frame['hex'], 'note': frame['description'],
                               'expect': {'kind': 'command', 'cmd': decoded.get('cmd'), 'seq': decoded.get('seq')}})
                continue
            key = source.split('/')[0]
            if key in PERMISSIVE:
                repository, licence = PERMISSIVE[key]
                expect = {'type': decoded.get('type')}
                if decoded.get('type') == 35:
                    decoded = {'cmd': decoded.get('cmd'), 'seq': decoded.get('seq')}
                    expect.update({'kind': 'command', 'cmd': decoded['cmd'], 'seq': decoded['seq']})
                for theirs, ours in (('unix', 'unix'), ('subsec', 'subsec'), ('heart_rate', 'hrRaw'), ('rr_ms', 'rrRaw'),
                                     ('counter', 'index'), ('record_version', 'version')):
                    if theirs in decoded:
                        expect[ours] = decoded[theirs]
                permissive4.append({'hex': frame['hex'], 'note': frame['description'], 'direction': frame['direction'],
                                    'source': repository + ' ' + source.split('/', 1)[1], 'licence': licence, 'expect': expect})
    return built5, built4, permissive4


GOLDEN_KEYS = {
    'band_state': 'bandState', 'heart_rate': 'hrRaw', 'layout': 'version', 'record_index': 'index', 'rr_ms': 'rrRaw',
    'skin_temp_c': 'skinTempC', 'spo2_percent': 'spo2Candidate', 'step_counter': 'stepCounter', 'temp_aux1_c': 'auxTemp1C',
    'unix_s': 'unix', 'accel_x': 'accelX5', 'gyro_z': 'gyroZ5', 'burst_counter': 'burstCounter', 'samples': 'opticalSamples',
    'command': 'cmd', 'newest_unix': 'newestUnix', 'pages_behind': 'pagesBehind', 'event': 'eventId',
    'event_name': 'eventName', 'payload_hex': 'payloadHex', 'soc_percent': 'batteryPercent', 'millivolts': 'millivolts',
    'meta_type': 'metaType', 'text': 'text', 'packet_type': 'type',
}


def copy_golden(path):
    """Synthetic fixtures from LeonardSEO/wearable5.0 (MIT), with its expected values under this module's names."""
    out = []
    with open(path) as handle:
        for item in json.load(handle):
            if not item['name'].startswith('synthetic_'):
                continue  # the three "real_*_noop" fixtures originate in a non-permissive project
            expect = {}
            for key, value in item['expected'].items():
                if key in GOLDEN_KEYS:
                    expect[GOLDEN_KEYS[key]] = value.lower() if key == 'band_state' else value
            if item['expected'].get('packet_type') == 47 and item['expected'].get('layout') in (16, 17):
                expect = {'type': 47, 'version': item['expected']['layout'], 'unknown': True}
            if item['expected'].get('packet_type') == 43:
                expect = {'type': 43, 'kind': 'other'}
            if item['expected'].get('packet_type') == 36:
                expect.pop('type', None)
                expect['resultCode'] = item['expected']['result']
            out.append({'name': item['name'], 'hex': item['hex'], 'expect': expect})
    return out


def main(argv):
    if len(argv) < 2:
        print(__doc__)
        return 2
    out_dir = argv[1]
    research = argv[argv.index('--research') + 1] if '--research' in argv else None
    golden = argv[argv.index('--golden') + 1] if '--golden' in argv else None

    gen5 = build_gen5()
    gen4 = build_gen4()
    files = {
        'checksums.json': {
            'about': 'Checksum cases computed by generate.py (CRC-32 by zlib, the others bit by bit).',
            'cases': build_checksums(),
        },
        'whoop5-frames.json': {
            'about': 'WHOOP 5.0 / MG frames. "ember": built by generate.py from the layouts in PROTOCOL.md; no band data.',
            'ember': gen5,
        },
        'whoop4-frames.json': {
            'about': 'WHOOP 4.0 frames. "ember": built by generate.py from the layouts in PROTOCOL.md; no band data.',
            'ember': gen4,
        },
        'reassembly.json': {
            'about': 'Notification sequences and the frames a deframer must produce; expectations from generate.py\'s reference reassembler.',
            'cases': build_reassembly(gen5, gen4),
        },
    }
    if research:
        built5, built4, permissive4 = copy_research(research)
        files['whoop5-frames.json']['built'] = built5
        files['whoop5-frames.json']['builtAbout'] = (
            'Command frames built by the research scripts from documented opcodes and bodies (no capture copied). '
            'The first two are byte-identical to frames working clients send to a real WHOOP 5.0.')
        files['whoop4-frames.json']['built'] = built4
        files['whoop4-frames.json']['builtAbout'] = 'Command frames computed by the research scripts.'
        files['whoop4-frames.json']['permissive'] = permissive4
        files['whoop4-frames.json']['permissiveAbout'] = (
            'Frames quoted from repositories under a permissive licence; each entry names its repository, file and licence.')
    if golden:
        files['whoop5-frames.json']['leonardseo'] = copy_golden(golden)
        files['whoop5-frames.json']['leonardseoAbout'] = (
            'Synthetic fixtures from LeonardSEO/wearable5.0 fixtures/golden.json (MIT licence, copyright 2026 LeonardSEO), '
            'with that project\'s expected values: an independent implementation of the same layouts.')
    for name, content in files.items():
        with open(out_dir + '/' + name, 'w') as handle:
            json.dump(content, handle, indent=1)
            handle.write('\n')
        print('wrote', name)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
