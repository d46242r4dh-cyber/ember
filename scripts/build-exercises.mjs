#!/usr/bin/env node
/**
 * Builds public/data/exercises.json (an array of ExerciseDef) and
 * public/data/exercises.meta.json from the free-exercise-db dataset.
 *
 *   node scripts/build-exercises.mjs --source <path/to/dist/exercises.json>
 *   node scripts/build-exercises.mjs            (downloads the pinned commit)
 *
 * Source: https://github.com/yuhonas/free-exercise-db, data released into the
 * public domain under The Unlicense. The images in that repository are NOT
 * covered by that dedication (its README says so), so this script only links to
 * them by URL and never copies them.
 *
 * The source file is treated as data: it is parsed as JSON and nothing in it is
 * executed. To move to a newer upstream commit, change SOURCE_COMMIT and re-run;
 * the script fails loudly when an id used by the alias map has disappeared.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const SOURCE_REPO = 'https://github.com/yuhonas/free-exercise-db'
const SOURCE_COMMIT = '55d96380dc984af875228fb4ba576855584e67d9'
const RAW_BASE = `https://raw.githubusercontent.com/yuhonas/free-exercise-db/${SOURCE_COMMIT}`
const SOURCE_URL = `${RAW_BASE}/dist/exercises.json`
/** Verified with a real request: `${IMAGE_BASE}Air_Bike/0.jpg` answers 200 image/jpeg. */
const IMAGE_BASE = `${RAW_BASE}/exercises/`

const args = process.argv.slice(2)
const argValue = (flag) => {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = resolve(argValue('--out') ?? resolve(root, 'public/data'))

/** The type's comment names the singular; the source says 'kettlebells'. */
const EQUIPMENT_RENAME = { kettlebells: 'kettlebell' }

/**
 * Names people (and vision models describing a photo of a machine) actually
 * say, keyed by source id. Matching is insensitive to case, hyphens, plurals
 * and "pull up" / "pull-up" / "pullup", so one spelling per phrase is enough.
 */
const ALIASES = {
  // ---------------------------------------------------------------- chest
  'Barbell_Bench_Press_-_Medium_Grip': ['bench press', 'barbell bench press', 'flat bench press', 'flat barbell bench press', 'bench'],
  'Barbell_Incline_Bench_Press_-_Medium_Grip': ['incline bench press', 'incline barbell bench press', 'incline barbell press', 'incline bench'],
  Decline_Barbell_Bench_Press: ['decline bench press', 'decline barbell press'],
  'Close-Grip_Barbell_Bench_Press': ['close grip bench press', 'close grip bench', 'cgbp', 'narrow grip bench press'],
  Dumbbell_Bench_Press: ['dumbbell press', 'flat dumbbell press', 'dumbbell chest press', 'flat dumbbell bench press'],
  Incline_Dumbbell_Press: ['incline dumbbell bench press', 'incline dumbbell chest press'],
  Decline_Dumbbell_Bench_Press: ['decline dumbbell press'],
  Dumbbell_Flyes: ['dumbbell chest fly', 'chest fly', 'flat dumbbell fly'],
  Incline_Dumbbell_Flyes: ['incline fly', 'incline chest fly'],
  Machine_Bench_Press: ['chest press machine', 'machine chest press', 'seated chest press', 'chest press', 'seated chest press machine', 'selectorized chest press', 'vertical chest press', 'machine press'],
  Leverage_Chest_Press: ['plate loaded chest press', 'hammer strength chest press', 'iso-lateral chest press', 'lever chest press'],
  Leverage_Incline_Chest_Press: ['incline chest press machine', 'machine incline press', 'machine incline chest press', 'hammer strength incline press', 'plate loaded incline press'],
  Leverage_Decline_Chest_Press: ['decline chest press machine', 'machine decline press', 'hammer strength decline press'],
  Butterfly: ['pec deck', 'pec deck machine', 'pec deck fly', 'pec fly', 'pec fly machine', 'chest fly machine', 'machine fly', 'machine chest fly', 'butterfly machine', 'seated fly machine', 'pectoral fly machine'],
  Cable_Crossover: ['cable fly', 'cable chest fly', 'cable crossover machine', 'high to low cable fly', 'standing cable fly'],
  Low_Cable_Crossover: ['low to high cable fly', 'low cable fly'],
  Cable_Chest_Press: ['cable press', 'seated cable chest press'],
  Smith_Machine_Bench_Press: ['smith bench press', 'smith machine press', 'smith machine chest press'],
  Smith_Machine_Incline_Bench_Press: ['smith incline press', 'smith machine incline press'],
  Pushups: ['press-up'],
  'Dips_-_Chest_Version': ['dips', 'chest dip', 'parallel bar dips', 'dip station'],
  'Bent-Arm_Dumbbell_Pullover': ['dumbbell pullover', 'pullover'],

  // ---------------------------------------------------------------- back
  'Wide-Grip_Lat_Pulldown': ['lat pulldown', 'lat pulldown machine', 'wide grip pulldown', 'cable lat pulldown', 'pulldown', 'front lat pulldown', 'lat machine', 'pulldown machine'],
  'Close-Grip_Front_Lat_Pulldown': ['close grip lat pulldown', 'close grip pulldown', 'narrow grip lat pulldown'],
  Underhand_Cable_Pulldowns: ['reverse grip lat pulldown', 'underhand lat pulldown', 'supinated lat pulldown'],
  'V-Bar_Pulldown': ['neutral grip lat pulldown', 'v-bar lat pulldown'],
  One_Arm_Lat_Pulldown: ['single arm lat pulldown'],
  'Straight-Arm_Pulldown': ['straight arm lat pulldown', 'lat pushdown', 'cable pullover', 'stiff arm pulldown'],
  Seated_Cable_Rows: ['seated row', 'cable row', 'low row', 'seated low row', 'low pulley row', 'cable seated row'],
  Bent_Over_Barbell_Row: ['barbell row', 'bent over row', 'pendlay row'],
  'Reverse_Grip_Bent-Over_Rows': ['underhand barbell row', 'yates row'],
  'One-Arm_Dumbbell_Row': ['dumbbell row', 'single arm dumbbell row', 'one arm row', 'single arm row'],
  'Bent_Over_Two-Dumbbell_Row': ['bent over dumbbell row', 'two arm dumbbell row'],
  Dumbbell_Incline_Row: ['chest supported dumbbell row', 'incline dumbbell row', 'chest supported row'],
  'T-Bar_Row_with_Handle': ['t-bar row', 'landmine row'],
  'Lying_T-Bar_Row': ['chest supported t-bar row', 't-bar row machine', 'chest supported row machine'],
  Leverage_Iso_Row: ['iso-lateral row', 'hammer strength row', 'plate loaded row', 'lever row machine'],
  Leverage_High_Row: ['high row machine', 'hammer strength high row', 'iso-lateral high row', 'plate loaded high row'],
  Pullups: ['wide grip pull-up', 'overhand pull-up', 'pull-up bar'],
  'Chin-Up': ['chins', 'underhand pull-up', 'supinated pull-up'],
  Weighted_Pull_Ups: ['weighted chin-up'],
  'Band_Assisted_Pull-Up': ['banded pull-up', 'band pull-up'],
  Inverted_Row: ['australian pull-up', 'body row', 'bodyweight row'],
  Hyperextensions_Back_Extensions: ['back extension', 'hyperextension', 'hyperextension bench', '45 degree back extension', 'roman chair', 'roman chair back extension', 'back raise', 'lower back extension'],
  Barbell_Deadlift: ['deadlift', 'conventional deadlift'],
  Sumo_Deadlift: ['barbell sumo deadlift'],
  Romanian_Deadlift: ['rdl', 'barbell rdl', 'barbell romanian deadlift'],
  'Stiff-Legged_Dumbbell_Deadlift': ['dumbbell romanian deadlift', 'dumbbell rdl', 'dumbbell stiff leg deadlift', 'dumbbell deadlift'],
  'Stiff-Legged_Barbell_Deadlift': ['stiff leg deadlift', 'straight leg deadlift', 'sldl'],
  Trap_Bar_Deadlift: ['hex bar deadlift', 'trap bar'],
  Rack_Pulls: ['block pull'],
  Good_Morning: ['barbell good morning'],
  Barbell_Shrug: ['shrug'],
  Face_Pull: ['cable face pull', 'rope face pull'],
  Superman: ['superman hold'],

  // ---------------------------------------------------------------- shoulders
  Standing_Military_Press: ['overhead press', 'ohp', 'barbell overhead press', 'military press', 'standing barbell press', 'strict press', 'standing overhead press'],
  Seated_Barbell_Military_Press: ['seated overhead press', 'seated military press'],
  Barbell_Shoulder_Press: ['seated barbell shoulder press', 'seated barbell press'],
  Dumbbell_Shoulder_Press: ['shoulder press', 'dumbbell overhead press', 'seated dumbbell shoulder press'],
  Standing_Dumbbell_Press: ['standing dumbbell shoulder press', 'standing dumbbell overhead press'],
  Arnold_Dumbbell_Press: ['arnold press'],
  Machine_Shoulder_Military_Press: ['shoulder press machine', 'machine shoulder press', 'seated shoulder press machine', 'overhead press machine', 'machine overhead press', 'selectorized shoulder press'],
  Leverage_Shoulder_Press: ['plate loaded shoulder press', 'hammer strength shoulder press', 'iso-lateral shoulder press'],
  Smith_Machine_Overhead_Shoulder_Press: ['smith machine shoulder press', 'smith shoulder press', 'smith machine overhead press'],
  Side_Lateral_Raise: ['lateral raise', 'dumbbell lateral raise', 'side raise', 'lat raise', 'dumbbell side raise'],
  'Standing_Low-Pulley_Deltoid_Raise': ['cable lateral raise', 'single arm cable lateral raise'],
  Front_Dumbbell_Raise: ['front raise', 'dumbbell front raise'],
  Front_Plate_Raise: ['plate front raise', 'plate raise'],
  Reverse_Flyes: ['rear delt fly', 'dumbbell reverse fly', 'rear delt raise', 'bent over reverse fly', 'rear delt dumbbell fly'],
  Reverse_Machine_Flyes: ['reverse pec deck', 'rear delt machine', 'rear delt fly machine', 'reverse fly machine', 'machine reverse fly', 'rear deltoid machine', 'reverse pec deck fly'],
  Cable_Rear_Delt_Fly: ['cable reverse fly', 'rear delt cable fly'],
  Upright_Barbell_Row: ['upright row', 'barbell upright row'],
  Push_Press: ['barbell push press'],
  'Handstand_Push-Ups': ['hspu'],
  Battling_Ropes: ['battle ropes', 'rope waves', 'heavy ropes', 'battle rope waves'],

  // ---------------------------------------------------------------- arms
  Barbell_Curl: ['barbell bicep curl', 'standing barbell curl', 'straight bar curl'],
  'EZ-Bar_Curl': ['ez curl', 'easy bar curl', 'curl bar curl', 'ez bar bicep curl'],
  Dumbbell_Bicep_Curl: ['dumbbell curl', 'bicep curl', 'standing dumbbell curl', 'curl', 'arm curl'],
  Dumbbell_Alternate_Bicep_Curl: ['alternating dumbbell curl', 'alternate dumbbell curl'],
  Hammer_Curls: ['dumbbell hammer curl', 'neutral grip curl'],
  Incline_Dumbbell_Curl: ['incline curl'],
  Concentration_Curls: ['dumbbell concentration curl'],
  Preacher_Curl: ['barbell preacher curl', 'ez bar preacher curl', 'preacher bench curl', 'scott curl'],
  Machine_Preacher_Curls: ['preacher curl machine', 'preacher machine', 'seated preacher curl machine'],
  Machine_Bicep_Curl: ['bicep curl machine', 'arm curl machine', 'machine curl', 'seated bicep curl machine'],
  Standing_Biceps_Cable_Curl: ['cable curl', 'cable bicep curl', 'straight bar cable curl'],
  'Cable_Hammer_Curls_-_Rope_Attachment': ['rope hammer curl', 'cable hammer curl', 'rope curl'],
  Reverse_Barbell_Curl: ['reverse curl'],
  Triceps_Pushdown: ['cable pushdown', 'cable tricep pushdown', 'straight bar pushdown', 'pushdown', 'tricep pressdown'],
  'Triceps_Pushdown_-_Rope_Attachment': ['rope pushdown', 'rope tricep pushdown', 'tricep rope pushdown'],
  Cable_Rope_Overhead_Triceps_Extension: ['overhead tricep extension', 'overhead cable tricep extension', 'rope overhead extension', 'cable overhead extension'],
  Standing_Dumbbell_Triceps_Extension: ['dumbbell overhead tricep extension', 'overhead dumbbell extension', 'dumbbell french press'],
  'EZ-Bar_Skullcrusher': ['skull crusher', 'lying tricep extension', 'nose breaker', 'french press'],
  Lying_Dumbbell_Tricep_Extension: ['dumbbell skull crusher'],
  Tricep_Dumbbell_Kickback: ['tricep kickback', 'dumbbell kickback'],
  Machine_Triceps_Extension: ['tricep extension machine', 'seated tricep extension machine'],
  Dip_Machine: ['seated dip machine', 'tricep dip machine', 'machine dip', 'tricep press machine', 'seated tricep press'],
  'Dips_-_Triceps_Version': ['tricep dips', 'bodyweight dips'],
  Bench_Dips: ['tricep bench dips', 'chair dips'],
  'Palms-Up_Barbell_Wrist_Curl_Over_A_Bench': ['wrist curl', 'barbell wrist curl', 'forearm curl'],
  'Palms-Down_Wrist_Curl_Over_A_Bench': ['reverse wrist curl'],
  Farmers_Walk: ["farmer's carry"],

  // ---------------------------------------------------------------- legs and glutes
  Barbell_Squat: ['squat', 'back squat', 'barbell back squat', 'high bar squat', 'low bar squat'],
  Front_Barbell_Squat: ['front squat', 'barbell front squat'],
  Goblet_Squat: ['dumbbell goblet squat', 'kettlebell goblet squat'],
  Bodyweight_Squat: ['air squat'],
  Smith_Machine_Squat: ['smith squat', 'smith machine back squat'],
  Hack_Squat: ['hack squat machine', 'machine hack squat', 'hack squat sled', 'plate loaded hack squat'],
  Leg_Press: ['leg press machine', '45 degree leg press', 'incline leg press', 'sled leg press', 'plate loaded leg press'],
  Leg_Extensions: ['leg extension machine', 'quad extension', 'knee extension', 'seated leg extension', 'quad extension machine'],
  Seated_Leg_Curl: ['leg curl', 'leg curl machine', 'seated leg curl machine', 'seated hamstring curl', 'hamstring curl machine', 'hamstring curl'],
  Lying_Leg_Curls: ['lying leg curl machine', 'prone leg curl', 'lying hamstring curl', 'leg curl', 'hamstring curl'],
  Standing_Leg_Curl: ['standing leg curl machine', 'single leg standing curl'],
  Thigh_Abductor: ['hip abductor', 'hip abduction', 'hip abduction machine', 'abductor machine', 'outer thigh machine', 'seated hip abduction'],
  Thigh_Adductor: ['hip adductor', 'hip adduction', 'hip adduction machine', 'adductor machine', 'inner thigh machine', 'seated hip adduction'],
  Standing_Calf_Raises: ['calf raise machine', 'standing calf raise machine', 'calf raise', 'machine calf raise', 'calf machine'],
  Seated_Calf_Raise: ['seated calf raise machine', 'seated calf machine'],
  Calf_Press_On_The_Leg_Press_Machine: ['leg press calf raise', 'calf press on leg press'],
  Smith_Machine_Calf_Raise: ['smith calf raise'],
  Standing_Dumbbell_Calf_Raise: ['dumbbell calf raise'],
  Dumbbell_Lunges: ['lunge', 'forward lunge'],
  Dumbbell_Rear_Lunge: ['reverse lunge', 'dumbbell reverse lunge'],
  Bodyweight_Walking_Lunge: ['walking lunge'],
  Split_Squat_with_Dumbbells: ['bulgarian split squat', 'dumbbell bulgarian split squat', 'rear foot elevated split squat', 'rfess', 'dumbbell split squat'],
  One_Leg_Barbell_Squat: ['barbell bulgarian split squat'],
  'Smith_Single-Leg_Split_Squat': ['smith machine split squat', 'smith machine bulgarian split squat', 'smith machine lunge'],
  Dumbbell_Step_Ups: ['step-up', 'box step-up'],
  Barbell_Hip_Thrust: ['hip thrust', 'glute thrust'],
  Barbell_Glute_Bridge: ['weighted glute bridge'],
  Butt_Lift_Bridge: ['glute bridge', 'hip bridge', 'bridge'],
  'One-Legged_Cable_Kickback': ['cable kickback', 'cable glute kickback', 'glute cable kickback'],
  Glute_Kickback: ['donkey kick', 'bodyweight glute kickback', 'quadruped kickback'],
  Pull_Through: ['cable pull through'],
  Glute_Ham_Raise: ['ghr', 'glute ham developer', 'ghd raise'],
  Natural_Glute_Ham_Raise: ['nordic curl', 'nordic hamstring curl'],
  Reverse_Hyperextension: ['reverse hyper', 'reverse hyper machine'],
  Weighted_Sissy_Squat: ['sissy squat'],
  Sled_Push: ['prowler push', 'sled', 'push sled'],
  Front_Box_Jump: ['box jump'],
  'Smith_Machine_Stiff-Legged_Deadlift': ['smith machine rdl', 'smith machine romanian deadlift'],
  Smith_Machine_Bent_Over_Row: ['smith machine row'],

  // ---------------------------------------------------------------- core
  Crunches: ['ab crunch', 'abdominal crunch', 'floor crunch'],
  Ab_Crunch_Machine: ['machine crunch', 'ab machine', 'seated ab crunch', 'seated crunch machine', 'abdominal crunch machine'],
  Cable_Crunch: ['kneeling cable crunch'],
  Plank: ['front plank', 'forearm plank'],
  Side_Bridge: ['side plank'],
  Hanging_Leg_Raise: ['hanging knee raise'],
  Knee_Hip_Raise_On_Parallel_Bars: ["captain's chair", "captain's chair leg raise", 'vertical knee raise', 'vkr', 'power tower leg raise', 'knee raise'],
  Flat_Bench_Lying_Leg_Raise: ['lying leg raise', 'leg raise'],
  Ab_Roller: ['ab wheel', 'ab wheel rollout', 'ab rollout', 'wheel rollout'],
  Air_Bike: ['bicycle crunch', 'bicycle kicks'],
  Standing_Cable_Wood_Chop: ['wood chop', 'woodchopper', 'cable woodchop'],
  Decline_Crunch: ['decline sit-up', 'decline bench sit-up'],
  Overhead_Slam: ['medicine ball slam', 'ball slam', 'slam ball'],

  // ---------------------------------------------------------------- cardio
  Running_Treadmill: ['treadmill', 'treadmill run', 'treadmill running', 'running machine'],
  Jogging_Treadmill: ['treadmill jog', 'treadmill jogging'],
  Walking_Treadmill: ['treadmill walk', 'treadmill walking', 'incline walk', 'incline treadmill walk'],
  Elliptical_Trainer: ['elliptical', 'elliptical machine', 'cross trainer', 'elliptical cross trainer', 'arc trainer'],
  Bicycling_Stationary: ['stationary bike', 'exercise bike', 'upright bike', 'spin bike', 'spinning', 'indoor cycling', 'stationary bicycle', 'cycle ergometer', 'indoor bike', 'upright exercise bike'],
  Recumbent_Bike: ['recumbent exercise bike', 'recumbent stationary bike', 'recumbent cycle'],
  Fan_Bike: ['assault bike', 'air bike', 'airdyne', 'echo bike', 'air resistance bike'],
  Bicycling: ['cycling', 'bike ride', 'outdoor cycling', 'road cycling', 'biking'],
  Rowing_Stationary: ['rowing machine', 'rower', 'indoor rower', 'row erg', 'rowing ergometer', 'concept2 rower', 'erg', 'indoor rowing'],
  Stairmaster: ['stair climber', 'stair stepper', 'stair machine', 'stepper', 'stair climber machine', 'step machine'],
  Step_Mill: ['stair mill', 'revolving staircase', 'stair climber escalator'],
  Rope_Jumping: ['jump rope', 'skipping rope', 'skipping'],
  Trail_Running_Walking: ['trail run', 'hiking', 'hike'],
  Jumping_Jacks: ['star jumps'],
  Swimming_Freestyle: ['swimming', 'swim', 'front crawl'],

  // ---------------------------------------------------------------- kettlebell and olympic
  'One-Arm_Kettlebell_Swings': ['single arm kettlebell swing'],
  'Kettlebell_Turkish_Get-Up_Squat_style': ['turkish get-up', 'tgu'],
  'One-Arm_Kettlebell_Snatch': ['kettlebell snatch'],
  'Two-Arm_Kettlebell_Clean': ['kettlebell clean'],
  Snatch: ['barbell snatch'],
}

/**
 * Common machines and activities the source lacks. Instructions are written
 * for Ember; ids are prefixed so they can never collide with a source id.
 */
const EXTRA = [
  {
    id: 'ember_assisted_pull_up_machine',
    name: 'Assisted Pull-Up Machine',
    force: 'pull', level: 'beginner', mechanic: 'compound', equipment: 'machine', category: 'strength',
    primaryMuscles: ['lats'], secondaryMuscles: ['biceps', 'middle back', 'forearms'],
    aliases: ['assisted pull-up', 'assisted chin-up machine', 'assisted chin dip machine', 'pull-up assist machine', 'machine assisted pull-up', 'counterweight pull-up', 'gravitron', 'assisted chin-up'],
    instructions: [
      'Select the assistance weight. On this machine a heavier setting makes the pull-up easier, because the stack pushes you up.',
      'Kneel or stand on the platform and take the overhead handles slightly wider than your shoulders.',
      'Pull your chest toward the handles by driving your elbows down and back, without swinging.',
      'Lower yourself under control until your arms are straight, then repeat.',
    ],
  },
  {
    id: 'ember_assisted_dip_machine',
    name: 'Assisted Dip Machine',
    force: 'push', level: 'beginner', mechanic: 'compound', equipment: 'machine', category: 'strength',
    primaryMuscles: ['triceps'], secondaryMuscles: ['chest', 'shoulders'],
    aliases: ['assisted dip', 'machine assisted dip', 'dip assist machine', 'counterweight dip'],
    instructions: [
      'Select the assistance weight. A heavier setting makes the dip easier.',
      'Kneel or stand on the platform and grip the dip handles with your arms straight and shoulders down.',
      'Bend your elbows to lower yourself until your upper arms are about parallel to the floor.',
      'Press back up until your arms are straight, then repeat.',
    ],
  },
  {
    id: 'ember_glute_kickback_machine',
    name: 'Glute Kickback Machine',
    force: 'push', level: 'beginner', mechanic: 'isolation', equipment: 'machine', category: 'strength',
    primaryMuscles: ['glutes'], secondaryMuscles: ['hamstrings'],
    aliases: ['machine glute kickback', 'glute machine', 'rear kick machine', 'donkey kick machine', 'butt blaster', 'standing glute kickback machine', 'hip extension machine', 'glute kickback'],
    instructions: [
      'Set the weight, brace your forearms or chest on the pads and place one foot against the kick plate.',
      'Keeping your back still, push the plate back and up by extending your hip until your thigh is in line with your torso.',
      'Squeeze the glute briefly, then return slowly without letting the stack touch down.',
      'Finish the set and repeat with the other leg.',
    ],
  },
  {
    id: 'ember_hip_thrust_machine',
    name: 'Hip Thrust Machine',
    force: 'push', level: 'beginner', mechanic: 'isolation', equipment: 'machine', category: 'strength',
    primaryMuscles: ['glutes'], secondaryMuscles: ['hamstrings', 'quadriceps'],
    aliases: ['machine hip thrust', 'glute drive', 'glute drive machine', 'glute bridge machine', 'hip thruster', 'plate loaded hip thrust'],
    instructions: [
      'Sit with your upper back against the pad, fasten the belt or pad across your hips and plant your feet about hip-width apart.',
      'Drive through your heels to lift your hips until your torso and thighs form a straight line.',
      'Pause with the glutes squeezed, then lower under control and repeat.',
    ],
  },
  {
    id: 'ember_seated_row_machine',
    name: 'Seated Row Machine',
    force: 'pull', level: 'beginner', mechanic: 'compound', equipment: 'machine', category: 'strength',
    primaryMuscles: ['middle back'], secondaryMuscles: ['lats', 'biceps', 'shoulders'],
    aliases: ['machine row', 'seated machine row', 'machine seated row', 'chest supported machine row', 'selectorized row', 'row machine', 'mid row machine', 'seated mid row', 'seated row machine chest supported'],
    instructions: [
      'Adjust the seat so the handles are level with your lower chest, and set the chest pad so you can just reach the handles with straight arms.',
      'Keeping your chest on the pad, pull the handles toward your ribs and squeeze your shoulder blades together.',
      'Return slowly until your arms are straight, then repeat.',
    ],
  },
  {
    id: 'ember_lateral_raise_machine',
    name: 'Lateral Raise Machine',
    force: 'push', level: 'beginner', mechanic: 'isolation', equipment: 'machine', category: 'strength',
    primaryMuscles: ['shoulders'], secondaryMuscles: ['traps'],
    aliases: ['machine lateral raise', 'side raise machine', 'deltoid raise machine', 'lateral deltoid machine', 'shoulder raise machine', 'side lateral machine'],
    instructions: [
      'Adjust the seat so your shoulders line up with the pivot points, and rest your forearms or elbows against the pads.',
      'Raise your arms out to the sides until they are level with your shoulders, leading with the elbows.',
      'Lower slowly and repeat without shrugging.',
    ],
  },
  {
    id: 'ember_pullover_machine',
    name: 'Pullover Machine',
    force: 'pull', level: 'intermediate', mechanic: 'isolation', equipment: 'machine', category: 'strength',
    primaryMuscles: ['lats'], secondaryMuscles: ['chest', 'triceps', 'abdominals'],
    aliases: ['machine pullover', 'lat pullover machine', 'nautilus pullover'],
    instructions: [
      'Adjust the seat so your shoulders line up with the pivot point, fasten the belt and place your elbows on the pads.',
      'Drive your elbows down in an arc until the bar reaches your waist.',
      'Let the bar travel back overhead under control to stretch the lats, then repeat.',
    ],
  },
  {
    id: 'ember_torso_rotation_machine',
    name: 'Torso Rotation Machine',
    force: 'pull', level: 'beginner', mechanic: 'isolation', equipment: 'machine', category: 'strength',
    primaryMuscles: ['abdominals'],
    aliases: ['rotary torso', 'rotary torso machine', 'torso twist machine', 'oblique twist machine', 'seated torso rotation', 'oblique machine'],
    instructions: [
      'Sit upright, set the starting angle to one side and hold the handles or press your chest against the pad.',
      'Rotate your torso toward the other side using your obliques, keeping your hips still.',
      'Return slowly. Finish the set, then change the starting angle and repeat on the other side.',
    ],
  },
  {
    id: 'ember_back_extension_machine',
    name: 'Back Extension Machine',
    force: 'pull', level: 'beginner', mechanic: 'isolation', equipment: 'machine', category: 'strength',
    primaryMuscles: ['lower back'], secondaryMuscles: ['glutes', 'hamstrings'],
    aliases: ['seated back extension', 'machine back extension', 'lower back machine', 'seated back extension machine', 'seated lower back machine'],
    instructions: [
      'Sit with your upper back against the roller pad and your feet braced on the platform.',
      'Lean back against the pad by extending your lower back and hips until your torso is just past upright.',
      'Return forward under control and repeat without bouncing.',
    ],
  },
  {
    id: 'ember_seated_leg_press',
    name: 'Seated Leg Press',
    force: 'push', level: 'beginner', mechanic: 'compound', equipment: 'machine', category: 'strength',
    primaryMuscles: ['quadriceps'], secondaryMuscles: ['glutes', 'hamstrings', 'calves'],
    aliases: ['seated leg press machine', 'horizontal leg press', 'selectorized leg press', 'horizontal leg press machine'],
    instructions: [
      'Adjust the seat so your knees are bent to about 90 degrees with your feet shoulder-width apart on the platform.',
      'Press the platform away until your legs are almost straight, without locking your knees.',
      'Bend your knees to return under control, stopping before the weight stack touches down, then repeat.',
    ],
  },
  {
    id: 'ember_belt_squat',
    name: 'Belt Squat',
    force: 'push', level: 'intermediate', mechanic: 'compound', equipment: 'machine', category: 'strength',
    primaryMuscles: ['quadriceps'], secondaryMuscles: ['glutes', 'hamstrings', 'adductors'],
    aliases: ['belt squat machine', 'hip belt squat'],
    instructions: [
      'Fasten the belt around your hips, stand on the platform with your feet shoulder-width apart and release the safety.',
      'Squat down until your thighs are at least parallel to the platform, keeping your torso upright.',
      'Drive through your whole foot to stand back up, then repeat.',
    ],
  },
  {
    id: 'ember_kettlebell_swing',
    name: 'Kettlebell Swing',
    force: 'pull', level: 'beginner', mechanic: 'compound', equipment: 'kettlebell', category: 'strength',
    primaryMuscles: ['glutes', 'hamstrings'], secondaryMuscles: ['lower back', 'shoulders', 'abdominals', 'forearms'],
    aliases: ['kb swing', 'russian kettlebell swing', 'two handed kettlebell swing', 'american kettlebell swing', 'russian swing', 'two arm kettlebell swing'],
    instructions: [
      'Stand with your feet a little wider than your shoulders and the kettlebell on the floor about a foot in front of you.',
      'Hinge at the hips with a flat back, grip the handle with both hands and hike the kettlebell back between your legs.',
      'Snap your hips forward so the kettlebell floats up to chest height with your arms relaxed and straight.',
      'Let it fall back between your legs as you hinge again, and repeat in a steady rhythm.',
    ],
  },
  {
    id: 'ember_ski_erg',
    name: 'Ski Erg',
    force: 'pull', level: 'beginner', mechanic: 'compound', equipment: 'machine', category: 'cardio',
    primaryMuscles: ['lats'], secondaryMuscles: ['triceps', 'abdominals', 'glutes', 'hamstrings'],
    aliases: ['ski machine', 'ski ergometer', 'ski trainer', 'concept2 ski erg'],
    instructions: [
      'Stand facing the machine with your feet hip-width apart and take a handle in each hand above your head.',
      'Pull both handles down past your hips while hinging at the hips and bending your knees slightly.',
      'Let the handles return overhead as you stand tall, and repeat at a steady pace.',
    ],
  },
  {
    id: 'ember_vertical_climber',
    name: 'Vertical Climber',
    force: 'pull', level: 'intermediate', mechanic: 'compound', equipment: 'machine', category: 'cardio',
    primaryMuscles: ['quadriceps'], secondaryMuscles: ['glutes', 'lats', 'shoulders', 'calves'],
    aliases: ['climbing machine', 'versaclimber', 'vertical climbing machine', "jacob's ladder"],
    instructions: [
      'Step onto the pedals and hold the handles.',
      'Climb by pushing one leg down while pulling with the opposite arm, alternating sides in a smooth rhythm.',
      'Keep your torso close to the machine and continue for the planned time.',
    ],
  },
  {
    id: 'ember_running_outdoor',
    name: 'Running',
    force: 'push', level: 'beginner', mechanic: 'compound', equipment: 'body only', category: 'cardio',
    primaryMuscles: ['quadriceps'], secondaryMuscles: ['hamstrings', 'calves', 'glutes'],
    aliases: ['run', 'outdoor run', 'outdoor running', 'road running', 'jog', 'jogging'],
    instructions: [
      'Start with a few minutes of easy jogging or brisk walking to warm up.',
      'Run tall with relaxed shoulders, landing under your hips at a pace you can hold for the planned distance or time.',
      'Finish with a few minutes of walking to cool down.',
    ],
  },
  {
    id: 'ember_walking_outdoor',
    name: 'Walking',
    force: 'push', level: 'beginner', mechanic: 'compound', equipment: 'body only', category: 'cardio',
    primaryMuscles: ['quadriceps'], secondaryMuscles: ['hamstrings', 'calves', 'glutes'],
    aliases: ['walk', 'outdoor walk', 'brisk walk', 'power walk'],
    instructions: [
      'Walk at a brisk pace that raises your breathing while still letting you talk.',
      'Keep your posture tall and let your arms swing naturally.',
      'Continue for the planned time or distance.',
    ],
  },
  // Ice hockey, as the owner plays it: a game and a practice are logged as one timed set each,
  // and their energy uses the Compendium's ice hockey values (src/lib/training/strength.ts).
  // The built-in copy in src/features/train/logic/hockey.ts must match these two entries.
  {
    id: 'ember_ice_hockey_game',
    name: 'Ice Hockey Game',
    force: 'push', level: 'intermediate', mechanic: 'compound', equipment: 'other', category: 'cardio',
    primaryMuscles: ['quadriceps'], secondaryMuscles: ['glutes', 'hamstrings', 'calves', 'abdominals'],
    aliases: ['hockey', 'hockey game', 'ice hockey', 'hockey match', 'pickup hockey', 'drop-in hockey', 'beer league', 'rec league hockey'],
    instructions: [
      'Warm up off the ice with a few minutes of light jogging, leg swings and hip circles, then take some easy laps once you are on.',
      'Play short shifts of about 45 to 60 seconds at full effort and recover on the bench between them.',
      'Drink water between periods, and stretch your hips, groin and hamstrings after the game while they are warm.',
    ],
  },
  {
    id: 'ember_ice_hockey_practice',
    name: 'Ice Hockey Practice',
    force: 'push', level: 'intermediate', mechanic: 'compound', equipment: 'other', category: 'cardio',
    primaryMuscles: ['quadriceps'], secondaryMuscles: ['glutes', 'hamstrings', 'calves', 'abdominals'],
    aliases: ['hockey practice', 'skate', 'skating practice', 'scrimmage', 'hockey training', 'hockey drills', 'stick and puck', 'power skating'],
    instructions: [
      'Start with a few easy laps, then build speed through skating drills such as crossovers, stops and starts, and backward skating.',
      'Work through passing, puck-handling and shooting drills with your knees bent and your head up.',
      'Finish with a few slow laps and a stretch for your hips and legs.',
    ],
  },
  // Golf, as the owner plays it: a round of 9 or 18 holes is logged as one timed set, and its
  // energy uses the Compendium's golf value (src/lib/training/strength.ts).
  // The built-in copy in src/features/train/logic/golf.ts must match these two entries.
  {
    id: 'ember_golf_9_holes',
    name: 'Golf Round (9 Holes)',
    force: 'pull', level: 'beginner', mechanic: 'compound', equipment: 'other', category: 'cardio',
    primaryMuscles: ['quadriceps'], secondaryMuscles: ['glutes', 'calves', 'abdominals', 'lower back'],
    aliases: ['golf', 'golf round', 'golfing', '9 holes', 'nine holes', 'front nine', 'back nine'],
    instructions: [
      'Warm up before the first tee with a few minutes of walking, arm circles, trunk turns and some easy half swings.',
      'Walk between shots if you can, and keep a steady pace between holes.',
      'Drink water as you go, and stretch your back, hips and shoulders after the round.',
    ],
  },
  {
    id: 'ember_golf_18_holes',
    name: 'Golf Round (18 Holes)',
    force: 'pull', level: 'beginner', mechanic: 'compound', equipment: 'other', category: 'cardio',
    primaryMuscles: ['quadriceps'], secondaryMuscles: ['glutes', 'calves', 'abdominals', 'lower back'],
    aliases: ['golf 18', '18 holes', 'eighteen holes', 'full round', 'full round of golf'],
    instructions: [
      'Warm up before the first tee with a few minutes of walking, arm circles, trunk turns and some easy half swings.',
      'Walk between shots if you can, eat something at the turn, and keep drinking water.',
      'Stretch your back, hips and shoulders after the round.',
    ],
  },
]

const KEY_ORDER = ['id', 'name', 'equipment', 'primaryMuscles', 'secondaryMuscles', 'category', 'aliases', 'level', 'mechanic', 'force', 'instructions', 'images']

/** Keeps only meaningful values, in a stable key order: no nulls, no empty strings, no empty arrays. */
function compact(entry) {
  const out = {}
  for (const key of KEY_ORDER) {
    const value = entry[key]
    if (value === null || value === undefined) continue
    if (typeof value === 'string' && value.trim() === '') continue
    if (Array.isArray(value)) {
      const items = value.filter((v) => typeof v === 'string' && v.trim() !== '').map((v) => v.trim())
      if (items.length === 0) continue
      out[key] = items
      continue
    }
    out[key] = typeof value === 'string' ? value.trim() : value
  }
  return out
}

const tidy = (text) => (typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : text)

function fail(message) {
  console.error(`build-exercises: ${message}`)
  process.exit(1)
}

async function readSource() {
  const path = argValue('--source')
  if (path) return readFileSync(resolve(path))
  const res = await fetch(SOURCE_URL)
  if (!res.ok) fail(`download failed: HTTP ${res.status} for ${SOURCE_URL}`)
  return Buffer.from(await res.arrayBuffer())
}

function convert(source) {
  if (!Array.isArray(source)) fail('source is not an array')
  const ids = new Set()
  const out = []
  for (const raw of source) {
    if (!raw || typeof raw.id !== 'string' || typeof raw.name !== 'string' || !Array.isArray(raw.primaryMuscles)) fail(`malformed source entry: ${JSON.stringify(raw).slice(0, 120)}`)
    if (!/^[A-Za-z0-9_-]+$/.test(raw.id)) fail(`unexpected characters in source id: ${raw.id}`)
    if (raw.id.startsWith('ember_')) fail(`source id collides with the ember_ prefix: ${raw.id}`)
    if (ids.has(raw.id)) fail(`duplicate source id: ${raw.id}`)
    ids.add(raw.id)
    const images = (Array.isArray(raw.images) ? raw.images : []).map((p) => {
      if (typeof p !== 'string' || !/^[A-Za-z0-9_\-/]+\.(jpg|jpeg|png|gif|webp)$/.test(p)) fail(`unexpected image path in ${raw.id}: ${p}`)
      return IMAGE_BASE + p
    })
    out.push(compact({
      id: raw.id,
      name: tidy(raw.name),
      equipment: EQUIPMENT_RENAME[raw.equipment] ?? raw.equipment,
      primaryMuscles: raw.primaryMuscles,
      secondaryMuscles: raw.secondaryMuscles,
      category: raw.category,
      aliases: ALIASES[raw.id],
      level: raw.level,
      mechanic: raw.mechanic,
      force: raw.force,
      instructions: (Array.isArray(raw.instructions) ? raw.instructions : []).map(tidy),
      images,
    }))
  }
  const missing = Object.keys(ALIASES).filter((id) => !ids.has(id))
  if (missing.length > 0) fail(`alias map names ids that are not in the source: ${missing.join(', ')}`)
  for (const extra of EXTRA) {
    if (!extra.id.startsWith('ember_')) fail(`extra entry without the ember_ prefix: ${extra.id}`)
    if (ids.has(extra.id)) fail(`duplicate extra id: ${extra.id}`)
    ids.add(extra.id)
    out.push(compact(extra))
  }
  const names = new Map()
  for (const e of out) {
    const key = e.name.toLowerCase()
    if (names.has(key)) fail(`two entries share the name "${e.name}": ${names.get(key)} and ${e.id}`)
    names.set(key, e.id)
  }
  return out
}

const tally = (list, pick) => {
  const counts = {}
  for (const e of list) {
    const key = pick(e) ?? 'unknown'
    counts[key] = (counts[key] ?? 0) + 1
  }
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])))
}

const sourceBytes = await readSource()
const exercises = convert(JSON.parse(sourceBytes.toString('utf8')))
const json = JSON.stringify(exercises)
const gzipBytes = gzipSync(Buffer.from(json), { level: 9 }).length
const withAliases = exercises.filter((e) => e.aliases)

const meta = {
  source: {
    repository: SOURCE_REPO,
    url: SOURCE_URL,
    commit: SOURCE_COMMIT,
    sha256: createHash('sha256').update(sourceBytes).digest('hex'),
    licence: 'The Unlicense (public domain dedication); applies to the exercise data (JSON)',
    licenceUrl: `${RAW_BASE}/LICENSE`,
  },
  images: {
    baseUrl: IMAGE_BASE,
    note: 'Linked by URL, not copied. The source README says the images came from an upstream project and must not be assumed to be public domain.',
  },
  counts: {
    total: exercises.length,
    fromSource: exercises.length - EXTRA.length,
    added: EXTRA.length,
    withAliases: withAliases.length,
    aliases: withAliases.reduce((n, e) => n + e.aliases.length, 0),
    withImages: exercises.filter((e) => e.images).length,
    withInstructions: exercises.filter((e) => e.instructions).length,
    byCategory: tally(exercises, (e) => e.category),
    byEquipment: tally(exercises, (e) => e.equipment),
  },
  bytes: { raw: Buffer.byteLength(json), gzip: gzipBytes },
}

mkdirSync(outDir, { recursive: true })
writeFileSync(resolve(outDir, 'exercises.json'), json)
writeFileSync(resolve(outDir, 'exercises.meta.json'), JSON.stringify(meta, null, 2) + '\n')
console.log(`exercises: ${meta.counts.total} (${meta.counts.fromSource} from source + ${meta.counts.added} added), ${meta.counts.aliases} aliases on ${meta.counts.withAliases} entries`)
console.log(`exercises.json: ${meta.bytes.raw} bytes raw, ${meta.bytes.gzip} bytes gzip -9`)
