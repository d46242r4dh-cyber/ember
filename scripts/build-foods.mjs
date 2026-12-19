#!/usr/bin/env node
/*
 * Builds public/data/foods.json (the built-in food table) and public/data/foods.meta.json.
 *
 *   node scripts/build-foods.mjs                 download the source files (cached) and build
 *   node scripts/build-foods.mjs --src <dir>     build from a local copy of the SR Legacy ASCII files
 *   node scripts/build-foods.mjs --list          also print "pop  name  <-  USDA description" per food
 *   node scripts/build-foods.mjs --mismatched    also print the foods dropped by the energy check
 *   node scripts/build-foods.mjs --why <regex>   also print what happened to each matching USDA description
 *
 * Source
 *   USDA National Nutrient Database for Standard Reference, Legacy Release (April 2018), the
 *   "SR Legacy" data type of USDA FoodData Central. U.S. Department of Agriculture, Agricultural
 *   Research Service. A work of the US government: public domain (USDA asks only for a citation).
 *
 *   fdc.nal.usda.gov is not reachable from the build machine, so the original ASCII release files
 *   (FOOD_DES.txt, NUT_DATA.txt, WEIGHT.txt, FD_GROUP.txt) are read from a GitHub mirror, pinned
 *   to one commit and checked against the SHA-256 sums below:
 *
 *     https://github.com/cokegoddo/caloriebase/tree/03f88b4df45ebcb14010876e1125f16e9a7453eb/data/sr
 *
 *   The mirror carries the files unmodified, states the data is USDA SR Legacy / public domain and
 *   adds no licence of its own to them. Provenance was checked three ways: the record counts
 *   equal the ones in USDA's SR-Legacy documentation (7,793 foods, 644,125 nutrient values,
 *   14,449 weights); 7,754 of the food ids also exist in an independent 2016 mirror of SR28
 *   (github.com/maxsu/USDA-SR28) and 97% of those have identical energy, protein and fat (the
 *   rest are USDA's own SR28 -> Legacy updates); and well-known values match (butter 717 kcal,
 *   banana 89, roasted chicken breast 165, raw egg 143 per 100 g).
 *
 * What this script does
 *   1. Keeps the foods a person actually logs: drops whole groups (baby foods, American
 *      Indian/Alaska Native foods), brand and restaurant-chain items except a short list of
 *      staples, obscure cuts and variants, and keeps the most popular foods of each group.
 *   2. Checks energy: skips foods without a kcal value and foods whose kcal disagrees with
 *      4P + 4C + 9F + 7A by more than 25% and more than 40 kcal.
 *   3. Renames USDA's inverted descriptions ("Chicken, broilers or fryers, breast, meat only,
 *      cooked, roasted" -> "Chicken breast, roasted"); the original stays in a separate field.
 *   4. Drops near-duplicates (same name after renaming) and assigns a popularity weight (1-99)
 *      used to break ties in search.
 *
 * Output format: see src/lib/food/staples.ts.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const SOURCE = {
  name: 'USDA National Nutrient Database for Standard Reference, Legacy Release (SR Legacy, April 2018)',
  publisher: 'U.S. Department of Agriculture, Agricultural Research Service',
  license: 'Public domain (US government work)',
  repo: 'cokegoddo/caloriebase',
  commit: '03f88b4df45ebcb14010876e1125f16e9a7453eb',
  dir: 'data/sr',
  files: {
    'FOOD_DES.txt': '60ba3f0c1d3b45011b3dfd2abd000acaaa4c091ffe6daff7f99ecb6883953e54',
    'NUT_DATA.txt': 'ba6bc3182c807a630b4664dbfdaebb58d52b177421e4c4d4620a00ba2cf2bbd8',
    'WEIGHT.txt': '662fac261f347a5336de311c3af626b443c12ad4aae5213c7cdc976fe40bc42a',
    'FD_GROUP.txt': '2aa0ebcaecf5c4e65a1971649a421670f4bb59e97deba785b32f081c4ae2b7b9',
  },
}
const SOURCE_URL = `https://github.com/${SOURCE.repo}/tree/${SOURCE.commit}/${SOURCE.dir}`
const FORMAT_VERSION = 1
const MAX_PORTIONS = 6
const MAX_PORTION_GRAMS = 1000

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const argValue = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined)

// ------------------------------------------------------------------ load

async function loadFile(name) {
  const expected = SOURCE.files[name]
  const local = argValue('--src')
  const cacheDir = join(tmpdir(), `ember-sr-legacy-${SOURCE.commit.slice(0, 12)}`)
  const path = local ? join(local, name) : join(cacheDir, name)
  if (!existsSync(path)) {
    if (local) throw new Error(`Missing ${path}`)
    const url = `https://raw.githubusercontent.com/${SOURCE.repo}/${SOURCE.commit}/${SOURCE.dir}/${name}`
    process.stderr.write(`downloading ${url}\n`)
    const res = await fetch(url)
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(path, Buffer.from(await res.arrayBuffer()))
  }
  const bytes = readFileSync(path)
  const sum = createHash('sha256').update(bytes).digest('hex')
  if (sum !== expected) throw new Error(`${name}: SHA-256 ${sum} does not match the pinned ${expected}`)
  // The release is ISO-8859-1; fields are ^-separated and text fields are wrapped in ~.
  return bytes
    .toString('latin1')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.split('^').map((cell) => cell.replace(/^~|~$/g, '')))
}

/** USDA nutrient numbers we keep. */
const NUTRIENTS = { 208: 'kcal', 203: 'p', 205: 'c', 204: 'f', 291: 'fib', 269: 'sug', 606: 'sat', 307: 'na', 221: 'alc' }

async function loadFoods() {
  const foods = new Map()
  for (const r of await loadFile('FOOD_DES.txt')) {
    // The note about USDA's Food Distribution Program marks the main record of a food; it is not part of the name.
    const main = /\s*\(Includes foods for USDA's Food Distribution Program\)/
    foods.set(r[0], { id: r[0], g: r[1], d: r[2].replace(main, '').replace(/\s+/g, ' ').replace(/\.$/, '').trim(), main: main.test(r[2]), n: {}, w: [] })
  }
  for (const r of await loadFile('NUT_DATA.txt')) {
    const key = NUTRIENTS[r[1]]
    const food = foods.get(r[0])
    const value = Number(r[2])
    if (key && food && Number.isFinite(value) && value >= 0) food.n[key] = value
  }
  for (const r of await loadFile('WEIGHT.txt')) {
    const food = foods.get(r[0])
    if (food) food.w.push({ seq: Number(r[1]), amount: Number(r[2]), desc: r[3], grams: Number(r[4]) })
  }
  const groups = Object.fromEntries((await loadFile('FD_GROUP.txt')).map((r) => [r[0], r[1]]))
  return { foods: [...foods.values()], groups }
}

// ------------------------------------------------------------------ select

/** How many foods each USDA food group may contribute, most popular first. */
const GROUP_QUOTA = {
  '0100': 150, // Dairy and Egg Products
  '0200': 45, // Spices and Herbs
  '0400': 65, // Fats and Oils
  '0500': 110, // Poultry Products
  '0600': 110, // Soups, Sauces, and Gravies
  '0700': 80, // Sausages and Luncheon Meats
  '0800': 50, // Breakfast Cereals
  '0900': 200, // Fruits and Fruit Juices
  '1000': 90, // Pork Products
  '1100': 330, // Vegetables and Vegetable Products
  '1200': 80, // Nut and Seed Products
  '1300': 130, // Beef Products
  '1400': 140, // Beverages
  '1500': 130, // Finfish and Shellfish Products
  '1600': 110, // Legumes and Legume Products
  '1700': 40, // Lamb, Veal, and Game Products
  '1800': 190, // Baked Products
  '1900': 130, // Sweets
  '2000': 100, // Cereal Grains and Pasta
  '2100': 110, // Fast Foods
  '2200': 60, // Meals, Entrees, and Side Dishes
  '2500': 80, // Snacks
  '3600': 50, // Restaurant Foods
}

/**
 * Brand and chain items worth keeping, with the name to show. Everything else that carries a
 * brand name (USDA writes them in capitals) is dropped.
 */
const BRAND_KEEP = {
  '01289': 'Kefir, lowfat, plain',
  19337: 'Aspartame sweetener, packet (Equal type)',
  19868: 'Sucralose sweetener, packet (Splenda type)',
  '08013': 'Cheerios cereal',
  '08010': "Cap'n Crunch cereal",
  '08038': 'Grape-Nuts cereal',
  '08049': 'Life cereal, plain',
  '08147': 'Shredded wheat cereal, big biscuit',
  '08061': 'Raisin bran cereal',
  '08029': 'Bran flakes cereal',
  43570: 'Honey Bunches of Oats cereal, honey roasted',
  14154: 'Red Bull energy drink',
  14156: 'Red Bull energy drink, sugar free',
  14022: 'Monster energy drink, low carb',
  14460: 'Gatorade sports drink',
  14461: 'Powerade sports drink, lemon-lime',
  14145: 'Sprite, lemon-lime soda',
  14062: 'Ensure nutritional shake',
  19155: 'Snickers bar',
  19141: "M&M's milk chocolate candies",
  19140: "M&M's peanut chocolate candies",
  19109: 'Kit Kat wafer bar',
  19150: "Reese's peanut butter cups",
  19160: 'Twix caramel cookie bars',
  19135: 'Milky Way bar',
  19159: '3 Musketeers bar',
  19370: 'Skittles candies',
  19156: 'Starburst fruit chews',
  19069: 'Butterfinger bar',
  19065: 'Almond Joy candy bar',
  19438: 'Rice Krispies Treats square',
  25051: 'Clif Bar',
  21228: "McDonald's hamburger",
  21233: "McDonald's cheeseburger",
  21232: "McDonald's Filet-O-Fish",
  21234: "McDonald's Quarter Pounder",
  21235: "McDonald's Quarter Pounder with cheese",
  21237: "McDonald's Big Mac",
  21238: "McDonald's french fries",
  21309: "McDonald's Chicken McNuggets",
  21319: "McDonald's hash brown",
  21321: "McDonald's hotcakes, plain",
  21355: "McDonald's McChicken sandwich",
  21357: "McDonald's Egg McMuffin",
  21359: "McDonald's Sausage McMuffin with egg",
  21339: "McDonald's McFlurry with Oreo cookies",
  21240: "Wendy's Classic Single hamburger with cheese",
  21246: "Wendy's chicken nuggets",
  21247: "Wendy's french fries",
  21249: 'Burger King french fries',
  21250: 'Burger King hamburger',
  21251: 'Burger King cheeseburger',
  21252: 'Burger King Whopper',
  21253: 'Burger King Whopper with cheese',
  21260: 'Taco Bell crunchy taco with beef, cheese and lettuce',
  21261: 'Taco Bell soft taco with beef, cheese and lettuce',
  21264: 'Taco Bell bean burrito',
  21265: 'Taco Bell Burrito Supreme with beef',
  21268: 'Taco Bell nachos',
  21434: 'KFC fried chicken breast, Original Recipe',
  21435: 'KFC fried chicken drumstick, Original Recipe',
  21436: 'KFC fried chicken thigh, Original Recipe',
  21437: 'KFC fried chicken wing, Original Recipe',
  21420: 'KFC coleslaw',
  21422: 'KFC popcorn chicken',
  21456: 'Popeyes fried chicken breast, mild',
  21415: 'Popeyes biscuit',
  21526: 'Chick-fil-A chicken sandwich',
  21143: 'Chick-fil-A Chick-n-Strips',
  21207: 'Subway turkey breast sub',
  21214: 'Subway tuna sub',
  21157: 'Subway meatball marinara sub',
  21152: 'Subway Club sub',
  21211: 'Subway oven roasted chicken sub',
  21293: "Pizza Hut cheese pizza, hand-tossed crust, 14\"",
  21296: "Pizza Hut pepperoni pizza, hand-tossed crust, 14\"",
  21277: "Domino's cheese pizza, hand-tossed crust, 14\"",
  21280: "Domino's pepperoni pizza, hand-tossed crust, 14\"",
}

const NOT_BRANDS = /\b(USDA|NFS|UHT|DHA|ARA|NS|RTE|RTF|RTB|RTS|UPC|II|III|BBQ|STYLE|WIC|BLT|LDL|HDL)\b/g
const isBrand = (desc) => /\b[A-Z][A-Z'&.-]{2,}\b/.test(desc.replace(NOT_BRANDS, '')) || /McDONALD|Gamesa|La Moderna|Goya|La Ricura|Post,|ZESPRI/.test(desc) ||
  /\b(Kraft|Pillsbury|Nabisco|Keebler|Archway|Udi's|Schar|Glutino|Van's|Rudi's|Pepperidge|Oscar Mayer|Hormel|Vitasoy|Heinz|Martha White|Mission Foods|Continental Mills|Interstate Brands|George Weston|Mckee|Sage Valley|Andrea's|Crunchmaster|Mary's Gone|Reddi Wip|Lean Pockets|Chobani|Dannon|Yoplait|Kashi|Quaker|Kellogg|General Mills|Malt-O-Meal|Nature's Path|Uncle Sam|Barbara's|Weetabix|Familia|Health Valley|Campbell|Progresso|Healthy Choice|Prego|Ragu|Stouffer|Banquet|Amy's|Tyson|Butterball|Louis Rich|Carl Buddig|Hebrew National|Morningstar|Gardenburger|Worthington|Loma Linda|Boca|Silk|Rice Dream|Hershey|Nestle|Mars|Ocean Spray|Minute Maid|Tropicana|Nesquik|Carnation|Slim-Fast|Zone Perfect|Balance|Power Bar|Powerbar|Tiger's Milk|Papa John|Little Caesars|Digiorno|Tombstone|Red Baron|Totino|Olive Garden|Applebee|Denny's|Cracker Barrel|Carrabba|On The Border|Friday's)\b/i.test(desc)

/** Descriptions that are never worth a slot, whatever the group. */
const DROP_ANY = new RegExp(
  [
    'babyfood', 'infant formula', 'toddler', 'child formula', 'USDA Commodity', 'Alaska Native', 'school lunch',
    'industrial', 'hydrogenated', 'for baking', 'confectionery', 'heavy duty', 'household',
    'nutritional supplement', 'meal replacement', 'protein supplement', 'formulated bar',
    'low sodium', 'low-sodium', 'reduced sodium', 'no salt added', 'without added sodium', 'sodium-free', 'unsalted tops',
    'with added solution', 'enhanced', 'mechanically', 'separable fat', 'variety meats',
    'dehydrated', 'freeze-dried', 'unprepared', 'dry mix', 'dry form', 'powder, unsweetened', 'not reconstituted',
    'undiluted', 'frozen concentrate', 'bottling', 'acid whey', 'whey, ', 'glucose reduced', 'stabilized',
    'imported', 'New Zealand', 'Australian', 'Wagyu',
    'fortified with', 'calcium-fortified', 'with added calcium', 'protein fortified', 'vitamin and mineral fortified',
    'with added nonfat milk solids', '^(?!Cheese).*without added vitamin', 'no sodium added', 'ultraviolet', 'low carbohydrate', 'reduced-calorie', 'low lactose', 'lactose reduced', 'cholesterol-free', 'low cholesterol', 'reduced cholesterol',
    'special dietary', 'dietetic', 'diabetic', 'analyzed prior', 'analyzed 20', 'old formula',
    'heavy syrup', 'extra heavy', 'extra light syrup', 'water pack', 'light syrup', 'syrup pack',
    'dry, prepared',
    'made with margarine', 'made with nonfat dry milk', 'prepared with 2% milk',
    'made with (water|milk)', 'prepared with (low ?fat|reduced|nonfat|skim)',
    'sprouted', 'leaves, ', 'pods, ', 'shoots', 'flowers', 'tuber', 'greens and turnips',
    'chain \\d', 'kids|kid\'s', 'from kid', 'from entree', 'family style, (?!.*(french fries|macaroni|fried mozzarella|chicken tenders|fish fillet|shrimp|sirloin|coleslaw|onion rings|hash browns|chili with))',
    'separated', 'packed in salt', 'freshly harvest', 'stored, raw', 'cooked-roasted', 'raw, lean only', 'ham -- water added', 'ham and water product', 'ham with natural juices', 'ham, shank', 'made with tofu', 'corn, peanut, and olive', 'liquid from stewed', 'honey-combed', "confectioner's coating", 'candies, tamarind', 'syrup, maple, canadian', 'kidney, all types', 'dried potatoes.*cheese', 'microwave(?!d)', 'not chocolate', 'pasteurized process cheese (food|product)',
    'egg, (whole|white|yolk), (dried|raw, frozen)', 'salted, sugared',
  ].join('|'),
  'i',
)

/** Extra drops per food group. */
const DROP_BY_GROUP = {
  '0100': /imitation|cheese substitute|dessert topping|milk substitutes|milk, goat|sheep|indian buffalo|human|producer|canned, (condensed|evaporated), (?!sweetened$|with added vitamin A$|nonfat)|dry, (?!nonfat, instant|whole)|filled|low moisture, part-skim, shredded|queso (?!fresco)|brick|caraway|cheshire|fontina|gjetost|limburger|port de salut|romano|roquefort|tilsit|pimento|neufchatel|fondue|mexican, (?!blend)|american cheddar|low-sodium|whipped cream substitute|ice cream (bar|cone|sundae|cookie)|milk dessert|eggnog|sour dressing|kefir|dulce|egg, (duck|goose|quail|turkey)|yogurt, (frozen|vanilla or lemon|chocolate|fruit variety|vanilla, non-fat)|tofu yogurt|parmesan cheese topping|shake, fast food/i,
  '0200': /seasoning mix|imitation|spearmint, dried|peppermint|mace|savory|chervil|fenugreek|poultry seasoning|pumpkin pie spice|fennel seed|celery seed|coriander seed|anise|caraway|cardamom|mustard seed|poppy|dill seed|marjoram|tarragon|saffron|capers|vinegar, (red wine|distilled)|vanilla extract, imitation/i,
  '0400': /margarine-like|shortening|animal fat|fish oil|^fat, (?!beef tallow|duck)|^oil, (?!olive|canola$|coconut$|avocado|peanut|sesame|sunflower, linoleic, \(approx|corn,|vegetable, soybean, refined|flaxseed|grapeseed|walnut|safflower, salad or cooking, high oleic|palm$|almond|soybean, salad or cooking$|corn and canola|mustard)|butter replacement|sandwich spread|margarine,(?!.*(regular, 80% fat, composite, stick, with salt$|tub, composite, with salt$))|^salad dressing, (?!.*(ranch dressing, (regular|reduced fat)$|italian dressing, commercial, regular$|thousand island, commercial, regular|french dressing, commercial, regular$|caesar dressing, regular|blue or roquefort cheese dressing, commercial, regular|mayonnaise, (regular|light)$|honey mustard, regular|balsamic|sesame seed|russian dressing$|coleslaw$|poppyseed|green goddess|buttermilk, lite|french, home recipe|vinegar and oil|mayonnaise-like|italian dressing, (fat-free|reduced fat)$|ranch dressing, fat-free|thousand island dressing, (fat-free|reduced fat)$|caesar, low calorie|french dressing, (fat-free|reduced fat)$))|creamy dressing|^mayonnaise, (?!reduced fat, with olive oil|made with tofu)|dressing, honey|butter, light|vegetable oil-butter|mayonnaise dressing/i,
  '0500': /stewing|roasting|capons|cornish|giblets|gizzard|heart|neck|back,|feet|skin \(|skin only|emu|ostrich|goose|pheasant|quail|squab|guinea|dove|grouse|pate|from whole|retail parts|canned, no broth|poultry|light meat, meat and skin|dark meat, meat and skin|fried, (batter|flour)|^duck, (?!domesticated, meat only, cooked|domesticated, meat and skin, cooked)|turkey.*(back|neck|skin from|drumstick, smoked|wing, smoked|fat$|patties|sticks|roast, boneless, frozen|and gravy|thigh, pre-basted|breast, pre-basted|bacon, unprepared|young|fryer-roasters|light or dark meat|canned|diced|gizzard|heart|liver, all classes, raw)|meat and skin and giblets|drumstick, meat and skin, raw|rotisserie.*(back|skin$)|chicken, (liver|canned).*raw|wing, meat only|leg, meat and skin, raw|chicken, broilers or fryers, (dark meat|light meat), meat only, cooked, (fried|stewed)|tenders, (cooked, (microwave|conventional)|uncooked)|patty.*uncooked|nuggets.*uncooked|dark meat, (drumstick|thigh), meat only, (raw|cooked, braised)|skinless, boneless.*braised|breaded, uncooked|bbq|oven-roasted, fat-free/i,
  '0600': /, dry, mix|, mix, dry|dehydrated|low sodium|reduced sodium|canned, prepared with equal volume milk|condensed, single brand|chunky|bouillon|cubed|stock, (?!chicken|beef)|^gravy, (?!beef, canned|chicken, canned|turkey, canned|mushroom, canned|brown, instant)|^sauce, (?!.*(barbecue$|pasta, spaghetti\/marinara, ready-to-serve$|alfredo|pesto|salsa, ready-to-serve$|hot chile, sriracha|worcestershire|teriyaki, ready-to-serve$|hoisin|fish, ready|oyster|cheese, ready|tartar, ready|steak|sweet and sour, ready|plum|ready-to-serve, pepper or hot|ready-to-serve, pepper, TABASCO|tomato chili|enchilada, red|horseradish|cocktail|duck|peanut, made from peanut butter|pizza, canned|salsa, verde|hollandaise|tzatziki|chili, peppers, hot|homemade, white, medium|peppers, hot, chili, mature red, canned))|^soup, (?!.*(chicken noodle, canned, (condensed|prepared with equal volume water)$|tomato, canned, (condensed|prepared with equal volume water)$|cream of mushroom, canned, (condensed|prepared with equal volume water)$|cream of chicken, canned, (condensed|prepared with equal volume water)$|vegetable beef, canned, prepared|minestrone, canned, prepared|clam chowder, new england, canned, (prepared with equal volume water|ready)|clam chowder, manhattan, canned, prepared|black bean, canned, prepared|pea, split with ham, canned, prepared|lentil with ham|beef noodle, canned, prepared|chicken with rice, canned, prepared|chicken vegetable, canned, prepared|onion, canned, prepared|vegetarian vegetable, canned, prepared|chicken broth, ready-to-serve|beef broth or bouillon canned, ready|stock, chicken, home-prepared|stock, beef, home-prepared|ramen noodle, (any|chicken|beef) flavor, dry$|egg drop|hot and sour|wonton|broccoli cheese, canned, condensed|chili beef, canned, prepared|cream of potato, canned, prepared with equal volume water|bean with (pork|ham), canned, prepared|chicken gumbo, canned, prepared|tomato rice, canned, prepared|cream of celery, canned, prepared with equal volume water|cream of asparagus, canned, prepared with equal volume water|cheese, canned, prepared with equal volume water|beef and vegetables, canned|chicken corn chowder|vegetable chicken|vegetable broth|miso|pho|tortilla))|^dip, (?!bean|salsa con queso)|fish broth|wasabi|split pea soup, canned, reduced|potato soup, instant/i,
  '0700': /loaf|beerwurst|blood|bockwurst|braunschweiger|cheesefurter|headcheese|honey roll|knackwurst|lebanon|liver (cheese|sausage)|liverwurst|luncheon (sausage)|mortadella|pate|scrapple|swisswurst|thuringer|yachtwurst|spread|rice links|new england|berliner|pickled|vienna|smoked link sausage, pork and beef, (flour|nonfat)|low fat|fat free|reduced fat(?!.*turkey)|lite|light(?! meat)|unheated|unprepared|prepackaged or deli|cured, (dried|corned beef|smoked, chopped|thin-sliced beef|sausage, cooked, smoked|luncheon meat, jellied)|sticks|heated|cooked, (grilled|pan-fried|microwaved|boiled)|97% fat free|meatless|bacon, turkey, (?!microwaved)|^frankfurter, (?!beef$|turkey$|chicken$|beef and pork$|pork$|meat$)|^bologna, (?!beef$|turkey$|beef and pork$|pork$)|^salami, (?!cooked, beef$|dry or hard, pork$|italian, pork$|cooked, turkey$|dry or hard, pork, beef$|cooked, beef and pork$)|^sausage, (?!.*(italian, pork, (raw|cooked)|pork and beef, fresh, cooked|turkey, breakfast links, mild|chicken and beef, smoked|polish, pork and beef, smoked|summer, pork and beef|italian, turkey, smoked|turkey, fresh, cooked|chorizo|pork, chorizo|smoked link sausage, pork$|breakfast sausage, beef|turkey, pork, and beef|italian, sweet, links|egg and cheese))|^pork sausage, (?!link\/patty, (cooked, pan-fried|unprepared)$|link\/patty, fully cooked, microwaved)|^kielbasa, (?!polish, turkey and beef, smoked$|fully cooked, grilled)|^ham, (?!sliced, (regular|pre-packaged, deli meat \(96%fat free)|chopped, canned|minced|honey, smoked, cooked|turkey, sliced|smoked, extra lean)|^turkey, (?!breast, (smoked|sliced, prepackaged)|white, rotisserie, deli cut|ham, sliced)|^turkey breast, (?!sliced, prepackaged|low salt)|^chicken breast, (?!deli, rotisserie|roll, oven-roasted|oven-roasted, fat-free, sliced)|^beef, (?!cured, pastrami|cured, corned beef, canned|chopped, cured, smoked|cured, dried|sausage, cooked)|^pastrami, (?!turkey$|beef, 98)|^bratwurst, (?!pork, cooked|chicken, cooked|beef and pork, smoked)|^luncheon meat, (?!pork, canned$|pork and chicken, minced, canned, includes SPAM|beef, thin sliced|pork, ham, and chicken, minced, canned, includes SPAM Lite)|bacon and beef/i,
  '0800': /dry$|instant.*dry|fortified, (?!plain, prepared)|with salt|corn grits, (?!white, regular and quick, enriched, cooked with water, without salt|yellow, regular and quick, enriched, cooked with water, without salt)|farina, (?!enriched, assorted brands.*cooked with water, without salt)|wheat, (?!shredded|puffed)|whole wheat hot|incaparina|oat bran|millet|rice, (?!puffed)|cream of rice|malt-o-meal|wheatena|maypo|ralston|toasted oat bran|wheat and bran|presweetened/i,
  '0900': /abiyuch|acerola|baobab|breadfruit|carissa|cherimoya|crabapples|custard-apple|durian|elderberries|feijoa|groundcherries|guanabana|horned melon|java-plum|jujube|loganberries|longans|loquats|mammy-apple|mangosteen|mulberries|nance|naranjilla|oheloberries|pitanga|prickly|pummelo|quinces|rambutan|rose-apples|roselle|rowal|sapodilla|sapote|soursop|sugar-apples|tamarind|boysenberries|^currants, (?!zante)|gooseberries|carambola|kumquats|litchis, dried|^persimmons, (?!japanese, raw)|candied|(orange|lemon) peel|with peel|stewed|dried.*(stewed|cooked)|frozen, sweetened|sweetened, (sliced|whole)|microwave|boiled|nectar\b|juice blend|juice cocktail|smoothie|^juice, (?!.*(raw|canned or bottled, unsweetened|unsweetened|100%|chilled, includes from concentrate$|pink|white))|with added ascorbic acid|california|florida|navels|valencias|rhubarb, frozen|^apples, (?!raw, (with|without) skin$|dried, sulfured, uncooked|raw, (fuji|gala|granny smith|golden delicious|red delicious|honeycrisp), with skin)|^pears, (?!raw$|asian, raw|raw, (bartlett|bosc)|canned, juice pack)|^plantains, (?!yellow, (raw|fried|baked)|green, (fried|boiled|raw))|melon balls|maraschino|fruit salad|prune puree|cranberry-orange|^olives, (?!ripe, canned \((small|jumbo)|pickled, canned or bottled, green)|^grapefruit, (?!raw, pink and red, all areas|raw, white, all areas|sections, canned, juice)|^cherries, (?!sweet, raw|sour, red, raw|tart, dried|sweet, canned, juice|sour, red, frozen, unsweetened)|^apricots, (?!raw|dried, sulfured, uncooked|canned, juice pack, with skin)|^peaches, (?!yellow, raw|raw$|canned, juice pack|dried, sulfured, uncooked|frozen, sliced, sweetened)|^pineapple, (?!raw, all varieties|canned, juice pack, solids and liquids|raw, extra sweet|frozen, chunks, sweetened)|^plums, (?!raw$|dried \(prunes\), uncooked)|^figs, (?!raw|dried, uncooked)|^raspberries, (?!raw|frozen, (red, )?unsweetened)|^blueberries, (?!raw|frozen, unsweetened|wild, frozen|dried, sweetened)|^blackberries, (?!raw|frozen, unsweetened)|^strawberries, (?!raw|frozen, unsweetened)|^grapes, (?!red or green|american type)|^tangerines, (?!\(mandarin oranges\), (raw|canned, juice pack$))|^fruit cocktail, (?!\(peach and pineapple and pear and grape and cherry\), canned, juice)|^applesauce, (?!canned, (unsweetened|sweetened), without added ascorbic)|^oranges, (?!raw, all commercial)|avocados, raw, (california|florida)|litchis, raw.+|guava sauce|^cranberry sauce, (?!canned, sweetened|jellied)|^lemon juice from concentrate, (?!canned or bottled$)|papaya, canned|jackfruit, canned|mango, dried.+|dates, deglet.+/i,
  '1000': /feet|tail|ears|jowl|stomach|chitterlings|brain|lung|pancreas|spleen|tongue|heart|kidney|liver|leaf fat|backfat|composite|carcass|bone-in.*(blade|sirloin).*(?<!broiled)$|slice|rump|shank half|whole, (?!.*roasted)|country-style, separable lean only, raw|extra lean \(approximately|regular \(approximately|canned|patties|steak, boneless, extra lean|loin, (blade|sirloin)|center rib|whole loin|top loin \(roasts\)|shoulder, (arm picnic|whole|blade, boston \(roasts\)|\(Boston butt\), blade \(steaks\), separable lean only|petite)|leg \(ham\), (rump|shank|whole, separable lean only, raw)|cured, (shoulder|breakfast strips|feet|salt pork|separable fat|ham -- water added|ham and water product|ham with natural juices)(?!.*(slice, boneless, separable lean and fat, heated, pan-broil|spiral slice, boneless, separable lean and fat, heated, roasted|whole, boneless, separable lean and fat, heated, roasted))|low sodium|rind|braised.*lean only|lean only, raw|raw$(?<!(tenderloin, separable lean only|ground, \d+% lean \/ \d+% fat|center loin \(chops\), bone-in, separable lean and fat|top loin \(chops\), boneless, separable lean and fat|spareribs, separable lean and fat|backribs, separable lean and fat|\(Boston butt\), blade \(steaks\), separable lean and fat|belly), raw)|oriental style|pickled|cured, bacon, (?!cooked, (pan-fried|baked|microwaved)$|pre-sliced, cooked, pan-fried)|bacon, cooked, broiled|canadian bacon, unprepared|sirloin \((chops|roasts)\)|tenderloin, separable lean and fat/i,
  '1100': /amaranth|arrowhead|arrowroot|balsam-pear|borage|broadbeans|burdock|butterbur|cardoon|celtuce|^chayote, (?!fruit, raw)|chicory|chrysanthemum|cornsalad|cowpeas|cress|dandelion|dock|drumstick|epazote|eppaw|fiddlehead|fireweed|fungi|gourd|hyacinth|jew's ear|jute|kanpyo|lambsquarters|lotus|malabar|mountain yam|mustard spinach|new zealand spinach|pepeao|pigeonpeas|poi$|pokeberry|purslane|salsify|sesbania|^taro, (?!cooked, without salt|raw)|tree fern|vinespinach|water convolvulus|waxgourd|winged bean|yardlong|yautia|pumpkin (flowers|leaves)|sweet potato leaves|taro (leaves|shoots)|radish seeds|alfalfa|celeriac, cooked|rutabagas, cooked.*with salt|with salt|frozen.*(?<!cooked, boiled, drained, without salt|unprepared)$|^potatoes, (?!.*(flesh and skin, raw$|russet, flesh and skin, (raw|baked)|red, flesh and skin, (raw|baked)|white, flesh and skin, (raw|baked)|baked, flesh, without salt|boiled, cooked without skin, flesh, without salt|boiled, cooked in skin, flesh, without salt|mashed, home-prepared, whole milk and (margarine|butter) added|hash brown, home-prepared|french fried, all types, salt (not )?added in processing, frozen, (home-prepared, )?oven-heated|scalloped, home-prepared with butter|au gratin, home-prepared from recipe using butter|roasted, salt added|baked, flesh and skin, without salt|microwaved, cooked in skin, flesh and skin, without salt|mashed, dehydrated, prepared from flakes without milk, whole milk and butter added|canned, drained solids$|yellow fleshed.*roasted|french fried, steak fries, salt added in processing, frozen, oven-heated|hash brown, frozen, plain, prepared))|^squash, (?!.*(summer, zucchini, includes skin, (raw|cooked, boiled, drained, without salt)|summer, all varieties, (raw|cooked, boiled, drained, without salt)|winter, butternut, (raw|cooked, baked, without salt)|winter, acorn, (raw|cooked, baked, without salt)|winter, spaghetti, (raw|cooked, boiled, drained, or baked, without salt)|summer, crookneck and straightneck, raw|winter, all varieties, cooked, baked, without salt|winter, hubbard, baked))|^peppers, (?!.*(sweet, (green|red|yellow), raw|sweet, (green|red), cooked, boiled, drained, without salt|sweet, (green|red), sauteed|jalapeno, raw|jalapeno, canned|hot chili, (green|red), raw|serrano, raw|chili, green, canned|banana, raw|hot pickled|sweet, red, canned|poblano|ancho))|^seaweed, (?!.*(kelp, raw|wakame, raw|spirulina, dried|laver, raw|agar, raw))|^tomato products, (?!.*(paste, without salt added|puree, without salt added|sauce, no salt added|canned, sauce$|canned, paste, with salt|canned, puree, with salt))|^tomatoes, (?!.*(red, ripe, raw, year round average|red, ripe, cooked$|red, ripe, canned, packed in tomato juice$|red, ripe, canned, stewed|sun-dried$|sun-dried, packed in oil|green, raw|grape, raw|crushed, canned|orange, raw|yellow, raw|roma))|^cabbage, (?!.*(raw$|cooked, boiled, drained, without salt$|red, raw|savoy, raw|chinese \((pak-choi|pe-tsai)\), (raw|cooked, boiled, drained, without salt)|napa|kimchi))|^corn, (?!.*(sweet, yellow, raw|sweet, yellow, cooked, boiled, drained, without salt|sweet, yellow, canned, whole kernel, drained solids|sweet, yellow, frozen, kernels cut off cob, boiled, drained, without salt|sweet, white, raw|sweet, yellow, canned, cream style, regular pack|sweet, yellow, frozen, kernels on cob, cooked, boiled, drained, without salt))|^beans, (?!.*(snap, green, (raw|cooked, boiled, drained, without salt|canned, regular pack, drained solids|frozen, cooked, boiled, drained without salt)|snap, yellow, raw|pinto, immature|fava, in pod, raw))|^peas, (?!.*(green, raw|green, cooked, boiled, drained, without salt|green \(.*\), canned, regular pack, drained|green, frozen, cooked, boiled, drained, without salt|edible-podded, (raw|boiled, drained, without salt|cooked, boiled, drained, without salt)))|^lima beans, (?!immature seeds, (cooked, boiled, drained, without salt|frozen, baby, cooked, boiled, drained, without salt))|^mushrooms, (?!.*(white, raw|white, cooked, boiled, drained, without salt|white, stir-fried|portabella, (raw|grilled)|brown, italian, or crimini, raw|shiitake, (raw|cooked, without salt|dried)|oyster, raw|canned, drained solids|enoki, raw|maitake, raw|chanterelle|morel))|^onions, (?!.*(raw$|cooked, boiled, drained, without salt|sweet, raw|spring or scallions \(includes tops and bulb\), raw|yellow, sauteed|red, raw|white, raw|young green, tops only))|^onion rings, (?!breaded, par fried, frozen, prepared)|^pickles, (?!cucumber, (dill or kosher dill|sweet \(|sour$))|^pickle relish, (?!sweet)|vegetables, mixed, (?!frozen, cooked, boiled, drained, without salt|canned, drained solids)|succotash|^turnip greens, (?!raw|cooked, boiled, drained, without salt)|^mustard greens, (?!raw|cooked, boiled, drained, without salt)|^collards, (?!raw|cooked, boiled, drained, without salt)|^kale, (?!raw|cooked, boiled, drained, without salt|scotch, raw)|^spinach, (?!raw|cooked, boiled, drained, without salt|frozen, chopped or leaf, cooked, boiled, drained, without salt|canned, regular pack, drained solids)|^broccoli, (?!raw|cooked, boiled, drained, without salt|frozen, chopped, cooked, boiled, drained, without salt|chinese, (raw|cooked)|flower clusters, raw|stalks, raw)|^carrots, (?!raw|cooked, boiled, drained, without salt|baby, raw|canned, regular pack, drained solids|frozen, cooked, boiled, drained, without salt)|^cauliflower, (?!raw|cooked, boiled, drained, without salt|frozen, cooked, boiled, drained, without salt|green, raw)|^asparagus, (?!raw|cooked, boiled, drained$|canned, drained solids|frozen, cooked, boiled, drained, without salt)|^beets, (?!raw|cooked, boiled, drained$|canned, drained solids|pickled, canned, solids and liquids)|^sweet potato, (?!.*(raw, unprepared|cooked, baked in skin, flesh, without salt|cooked, boiled, without skin$|canned, mashed|cooked, candied|french fried|frozen, cooked, baked, without salt))|^pumpkin, (?!raw|cooked, boiled, drained, without salt|canned, without salt)|^soybeans, (?!green, (raw|cooked, boiled, drained, without salt))|^mung beans, (?!mature seeds, sprouted, (raw|cooked, stir-fried))|lentils, sprouted, cooked|^eggplant, (?!raw|cooked, boiled, drained, without salt)|^okra, (?!raw|cooked, boiled, drained, without salt|frozen, cooked, boiled, drained, without salt)|^artichokes, (?!\(globe or french\), (raw|cooked, boiled, drained, without salt)|.*hearts)|^brussels sprouts, (?!raw|cooked, boiled, drained, without salt)|^leeks, (?!\(bulb and lower leaf-portion\), (raw|cooked, boiled, drained, without salt))|^turnips, (?!raw|cooked, boiled, drained, without salt)|^parsnips, (?!raw|cooked, boiled, drained, without salt)|^radishes, (?!raw|oriental, raw)|kohlrabi, cooked|^rutabagas, (?!raw|cooked, boiled, drained, without salt)|^chard, (?!swiss, (raw|cooked, boiled, drained, without salt))|^beet greens, (?!raw|cooked, boiled, drained, without salt)|^bamboo shoots, (?!canned, drained solids|raw)|potato (flour|puffs)|tomato powder|corn with red|peas and (carrots|onions), (?!frozen, cooked, boiled, drained, without salt)|catsup, low|yeast extract|nopales, cooked|hearts of palm, raw|grape leaves, raw|ginger root, pickled.*|waterchestnuts, chinese, \(matai\), raw|yam, cooked.*with salt|yambean.*cooked|shallots, freeze|chives, freeze|parsley, freeze|carrot, dehydrated|celery, cooked.*|cucumber, peeled|edamame, frozen, unprepared|garlic.+raw.+|lettuce, red leaf.+|collards, frozen|kale, frozen/i,
  '1200': /acorn|beechnuts|butternuts|chestnuts, (?!european, roasted)|ginkgo|hickory|pilinuts|breadfruit|breadnut|cottonseed|lotus|safflower|sisymbrium|watermelon seed|sesame (flour|meal)|sunflower seed (flour|butter, with salt)|formulated|coconut (cream, canned, sweetened|milk, frozen|water, ready-to-drink|meat, dried \(desiccated\), (creamed|toasted))|almond paste|hazelnuts or filberts, (blanched|dry roasted)|macadamia nuts, raw|mixed nuts, (?!dry roasted, with peanuts, with salt added$|oil roasted, with peanuts, with salt added$|oil roasted, without peanuts, with salt added|dry roasted, with peanuts, without salt)|pecans, oil roasted|pine nuts, pinyon|walnuts, (black|glazed|dry roasted)|pistachio nuts, raw|cashew nuts, oil roasted|almonds, (oil roasted.+lightly|honey roasted|blanched)|brazilnuts, dried, blanched|with salt added(?<!(almonds, dry roasted|cashew nuts, dry roasted|pistachio nuts, dry roasted|mixed nuts, (dry|oil) roasted, with(out)? peanuts|sunflower seed kernels, dry roasted|pumpkin and squash seed kernels, roasted|macadamia nuts, dry roasted|peanuts.+|almond butter, plain|cashew butter, plain|sesame butter, tahini, from roasted and toasted kernels \(most common type\)|pumpkin and squash seeds, whole, roasted), with salt added)|low-fat|partially defatted|sesame seed kernels, (dried|toasted, with)|sesame butter, (paste|tahini, from (raw|unroasted))|sunflower seed kernels, (toasted|oil roasted|from shell)|pumpkin and squash seeds, whole, roasted, without salt|almond butter, plain, with salt|sesame seeds, whole, roasted/i,
  '1300': /select|choice|prime(?! rib)|trimmed to 1\/4|retail cuts|carcass|suet|tallow|external fat|seam fat|grass-fed, (?!ground, raw|strip steaks, lean only, raw)|composite|sandwich steaks|flavored|grades, raw(?<!(ground, \d+% lean meat ?\/ ?\d+% fat|tenderloin steak, boneless, separable lean and fat, trimmed to 0" fat, all grades|ribeye.*all grades|top sirloin, steak, separable lean and fat, trimmed to 1\/8" fat, all grades|flank, steak, separable lean and fat, trimmed to 0" fat, all grades|brisket, whole, separable lean and fat, trimmed to 1\/8" fat, all grades|chuck eye roast, boneless, America's Beef Roast, separable lean and fat, trimmed to 0" fat, all grades|short ribs.*|top loin steak, boneless, lip-on, separable lean and fat, trimmed to 1\/8" fat, all grades), raw)|lip off|lip-on, separable lean only|bone-in, lip|small end \(ribs 10-12\).*lean only|large end|shoulder (pot roast|steak|top blade|petite)|mock tender|under blade|clod|knuckle|tip round|outside round|eye of round.*lean only|bottom round.*lean only|top round.*(lean only|pan-fried)|country-style|denver|chuck eye (steak|Country)|tenderloin roast|short loin, (?!(t-bone|porterhouse) steak, separable lean and fat, trimmed to 0" fat, all grades, cooked)|top loin petite|cap steak|filet|center steak|ball tip|tri-tip.*(lean only|raw)|flap|whole, (?!separable lean and fat, trimmed to 1\/8" fat, all grades)|point half|flat half.*(1\/8|lean only)|shank|plate|rib, (whole|shortribs, separable lean only)|back ribs.*lean only|loaf|ground, (patties, frozen|unspecified)|nuts|trimmed to 0" fat.*lean only|lean only, trimmed to 1\/8.*(?<!top sirloin.*broiled|tenderloin.*broiled)$|pan-broiled|cured, (?!corned beef, brisket, cooked|breakfast strips, cooked|pastrami)|round, (full cut|tip)|bottom sirloin|arm pot roast.*lean only|blade roast.*lean only|rib eye, small end|ribeye (cap|petite|filet)|chuck for stew.*raw|eye round (steak|roast).*raw/i,
  '1400': /powder(?!ed)|dry mix|mix, (?!.*prepared with water)|low calorie|sugar-free(?!.*(red bull))|sugar free(?!.*(red bull))|diet|reduced sugar|with aspartame|with (sodium )?saccharin|with added|fortified|enriched|decaffeinated|half the caffeine|breakfast blend|instant, (?!regular, prepared with water)|ready to drink.*(vanilla|mocha|iced)|creme de menthe|coffee liqueur|coffee with cream|daiquiri|pina colada|tequila sunrise|whiskey sour|rice \(sake\)|cooking|light, (low carb|higher alcohol)|higher alcohol|wine, (?!table, (red|white|all)$|dessert, (sweet|dry)$|rose|table, red, (merlot|cabernet sauvignon|pinot noir)$|table, white, (chardonnay|pinot gris|sauvignon blanc|riesling)$|light$|non-alcoholic)|distilled, (?!all|gin, 90|rum, 80|vodka, 80|whiskey, 86)|liqueur, coffee|malt (beverage|liquor)|aloe|chocolate-flavor beverage mix|cocoa mix|chocolate syrup|carob|cereal grain beverage|chicory|cranberry-(apple|apricot|grape)|citrus fruit juice drink|fruit punch(-flavor| juice drink, frozen)|grape (drink|juice drink)|kiwi strawberry|orange (drink|breakfast|and apricot)|pineapple and (grapefruit|orange)|tea, (instant|herb, other|hibiscus|black, ready to drink, (decaffeinated|lemon, (diet|sweetened))|green, ready-to-drink, (ginseng|citrus|diet)|ready-to-drink, (?!lemon$|unsweetened|sweetened$)|black, brewed, prepared with distilled|black, ready-to-drink, (peach|lemon, diet))|(?:^|, )water, (?!tap, drinking|bottled, generic|tap, municipal)|whey protein powder|protein powder|nutritional shake mix|rich chocolate, powder|yellow green|drink mix|(?:^|, )lemonade, (?!.*(frozen concentrate, white, prepared with water|fruit flavored drink))|limeade|fruit-flavored drink|vegetable and fruit juice|acai|mixed vegetable and fruit|dairy drink mix|eggnog-flavor|strawberry-flavor|orange-flavor|malted drink mix|meal supplement|soy protein|fruit juice drink, (?!greater than 3% juice, high vitamin c$)|tropical punch|wine, table, red, [A-Z](?!erlot|abernet S|inot N)|wine, table, white, [A-Z](?!hardonnay|inot G|auvignon|iesling)|horchata|chocolate drink|chocolate malt|(?:^|, )cranberry juice cocktail, (?!bottled$)|energy drink, (?!red bull)|sports drink, (?!.*(gatorade|powerade, lemon))|coconut water|rice milk|almond milk, (?!unsweetened, shelf stable|sweetened, vanilla)|oatmeal beverage|apple cider-flavored|clam and tomato|fruit punch drink, (?!without added nutrients, canned)|thirst quencher|vitamin water|propel|unsweetened, single|kefir/i,
  '1500': /roe|caviar|eel|burbot|butterfish|carp|cisco|croaker|cusk|dolphinfish, raw|drum|ling|lingcod|milkfish|monkfish, raw|mullet|ocean perch, (pacific|atlantic, raw)|pout|pike|pollock, (?!alaska, (cooked|raw)|atlantic, cooked)|pompano|pumpkin seed|rockfish, pacific, mixed species, raw|roughy, orange, raw|sablefish|scup|sea bass, mixed species, raw|seatrout|shad|shark|sheepshead|smelt|snapper, mixed species, raw|spot|sturgeon|sucker|sunfish|surimi|tilefish|turbot|whitefish|whiting|wolffish|yellowtail|bluefish|bass, (freshwater|striped)|catfish, channel, (wild|farmed, raw)|cod, (pacific|atlantic, (canned|dried))|flatfish|grouper, mixed species, raw|haddock, (raw|smoked)|halibut, (greenland|atlantic and pacific, raw|raw)|herring, (pacific|atlantic, (raw|kippered))|mackerel, (king|spanish|jack|pacific|atlantic, raw|salted)|perch|salmon, (chinook, (raw|smoked$)|chum|coho, (wild|farmed, raw)|pink, (raw|cooked)|sockeye, (raw|canned, total|canned, without)|atlantic, wild|red \(sockeye\), (filets|canned, smoked)|kippered)|swordfish, raw|trout, (?!rainbow, farmed, cooked|mixed species, cooked)|tuna, (fresh, (bluefin|skipjack)|skipjack|light, canned in oil, without|white, canned in (oil|water), without|light, canned in water, without)|anchovy, european, raw|tilapia, raw(?!$)|abalone|cuttlefish|whelk|conch|snail|crab, (?!alaska king, (cooked|imitation)|blue, (cooked|canned|crab cakes)|dungeness, cooked|queen, cooked)|crayfish, (?!mixed species, farmed, cooked)|lobster, (?!northern, cooked)|spiny lobster|shrimp, (?!mixed species, (raw|cooked, moist heat|cooked, breaded and fried|canned)(?: \(may)?)|clam, (?!mixed species, (raw|cooked, moist heat|canned, drained solids|cooked, breaded and fried))|mussel, blue, raw|octopus, common, raw|oyster, (?!eastern, (wild, raw|cooked, breaded and fried|farmed, raw|canned)|pacific, raw)|scallop, (?!mixed species, (cooked, breaded and fried|raw)|\(bay and sea\), cooked, steamed)|squid, mixed species, raw|frog|jellyfish|turtle|without salt|salmon nuggets|fish sticks.*(?<!frozen, prepared)$|fish portions and sticks, frozen, preheated|lox|aboriginal|native|gefiltefish|dried and salted|cod.*dried/i,
  '1600': /broadbeans|hyacinth|lupins|mothbeans|mungo beans|pigeon peas|winged beans|yardlong|^cowpeas, (?!common \(blackeyes, crowder, southern\), mature seeds, (cooked, boiled, without salt|canned, plain))|adzuki, (?!mature seeds?, cooked, boiled, without salt)|yokan|papad|okara|natto|carob|meat extender|soy (meal|flour, (?!full-fat, raw)|protein concentrate, produced by (acid|alcohol)|protein isolate, potassium)|peanut flour|soybean, curd|luncheon slices|sandwich spread|with salt(?<!(peanut butter, (smooth|chunk) style|peanuts, all types, (oil-roasted|dry-roasted)), with salt)|raw(?<!(peanuts, all types|lentils|tofu, (firm|soft|extra firm|silken)[^|]*|chickpeas \(garbanzo beans, bengal gram\), mature seeds|soybeans, mature seeds|beans, (black|pinto|kidney, red|navy|white), mature seeds|peas, (green, )?split, mature seeds|lentils, pink or red|hummus, home prepared|mung beans, mature seeds), raw)|^beans, (?!.*(black, mature seeds, (raw|cooked, boiled, without salt|canned)|pinto, mature seeds, (raw|cooked, boiled, without salt|canned, (solids and liquids|drained solids)$)|kidney, red, mature seeds, (raw|cooked, boiled, without salt|canned, (solids and liquids|drained solids)$)|kidney, all types, mature seeds, cooked, boiled, without salt|navy, mature seeds, (raw|cooked, boiled, without salt|canned)|white, mature seeds, (raw|cooked, boiled, without salt|canned)|great northern, mature seeds, (cooked, boiled, without salt|canned$)|baked, canned, (plain or vegetarian|with pork and tomato sauce|with franks|with pork$)|baked, home prepared|black turtle, mature seeds, (cooked, boiled, without salt|canned)|cranberry \(roman\), mature seeds, cooked, boiled, without salt|small white, mature seeds, cooked, boiled, without salt|pink, mature seeds, cooked, boiled, without salt|chili, barbecue, ranch style, cooked|liquid from stewed kidney))|chickpeas.*(?<!mature seeds, (raw|cooked, boiled, without salt|canned, (solids and liquids|drained solids|drained, rinsed in tap water)))$|^lima beans, (?!large, mature seeds, (cooked, boiled, without salt|canned)|thin seeded \(baby\), mature seeds, cooked, boiled, without salt)|^peanuts, (?!all types, (raw|oil-roasted, with salt|dry-roasted, (with|without) salt|cooked, boiled, with salt))|^peanut butter, (?!(smooth|chunk) style, with(out)? salt|smooth, reduced fat)|peanut butter with omega|peanut spread|^soymilk, (?!original and vanilla, unfortified|original and vanilla, with added calcium, vitamins A and D|chocolate, unfortified|\(all flavors\), unsweetened|\(all flavors\), (nonfat|lowfat))|soymilk \((all flavors)\), (?!unsweetened, with added calcium, vitamins A and D)|^tofu, (?!.*(raw, (firm|regular), prepared with calcium sulfate|firm, prepared with calcium sulfate and magnesium chloride|soft, prepared with calcium sulfate and magnesium chloride|extra firm, prepared with nigari|fried$|silken|hard, prepared with nigari))|soy sauce made from hydrolyzed|refried beans, canned, (vegetarian|fat-free)(?=x)|frijoles|vegetarian (fillets|meatloaf)|bacon bits|bacon, meatless|frankfurter, meatless|sausage, meatless|chicken, meatless.*|meatballs, meatless|noodles, chinese, cellophane|vermicelli, soy|tempeh, cooked|miso(?!$)|^lentils, (?!raw|mature seeds, cooked, boiled, without salt|pink or red, raw)|^peas, (?!(green, )?split, mature seeds, (raw|cooked, boiled, without salt))|^soybeans, (?!mature seeds, (raw|cooked, boiled, without salt|roasted, salted|dry roasted)|mature cooked, boiled, without salt)|^mung beans, (?!mature seeds, (raw|cooked, boiled, without salt))|falafel.+|^hummus, (?!commercial|home prepared)|chili with beans, canned.+|soy protein isolate.+|peanut butter, reduced sodium|fat free|low sodium|reduced sodium/i,
  '1700': /game meat(?!, (bison, (ground, cooked|top sirloin.*broiled|ground, raw)|deer, (ground, cooked|loin.*broiled|cooked, roasted)|elk, (cooked, roasted|ground, cooked)|rabbit, domesticated, composite of cuts, cooked, roasted|goat, cooked, roasted|buffalo, water, cooked))|bison, ground, grass-fed|variety meats|choice, raw|trimmed to 1\/8|lean only, trimmed|^lamb, (?!.*(ground, (raw|cooked, broiled)|leg, whole \(shank and sirloin\), separable lean and fat, trimmed to 1\/4" fat, choice, (raw|cooked, roasted)|loin, separable lean and fat, trimmed to 1\/4" fat, choice, cooked, broiled|rib, separable lean and fat, trimmed to 1\/4" fat, choice, cooked, (broiled|roasted)|shoulder, whole \(arm and blade\), separable lean and fat, trimmed to 1\/4" fat, choice, cooked, (braised|roasted)|foreshank, separable lean and fat, trimmed to 1\/4" fat, choice, cooked, braised|cubed for stew or kabob \(leg and shoulder\), separable lean only, trimmed to 1\/4" fat, cooked, (braised|broiled)|composite of trimmed retail cuts, separable lean and fat, trimmed to 1\/4" fat, choice, cooked))|^veal, (?!.*(ground, (raw|cooked, broiled)|loin, separable lean and fat, cooked, (braised|roasted)|leg \(top round\), separable lean and fat, cooked, (braised|pan-fried, (breaded|not breaded)|roasted)|cubed for stew \(leg and shoulder\), separable lean only, cooked, braised|rib, separable lean and fat, cooked, roasted|sirloin, separable lean and fat, cooked, roasted|shoulder, whole \(arm and blade\), separable lean and fat, cooked, braised|composite of trimmed retail cuts, separable lean and fat, cooked|breast, whole, boneless, separable lean and fat, cooked, braised))/i,
  '1800': /dry mix(?!, prepared)|mix, (?!.*prepared)|unenriched|low sodium|low-sodium|no salt|reduced-calorie|reduced calorie|reduced fat|low fat|lowfat|fat free|fat-free|sugar free|sugar-free|dietetic|special dietary|toasted(?<!(white, commercially prepared|wheat|whole-wheat, commercially prepared|rye|multi-grain|english muffins, plain|bagels, plain, enriched, with calcium propionate \(includes onion, poppy, sesame\)|french or vienna|pita, white), toasted)|gluten-free|^leavening agents, (?!baking (powder, double-acting, sodium aluminum sulfate|soda)|yeast, baker's, (active dry|compressed))|made with (margarine|shortening|vegetable)|^bread, (?!.*(white, commercially prepared( \(includes soft bread crumbs\))?$|white, commercially prepared, toasted|whole-wheat, commercially prepared|wheat$|wheat, toasted|rye$|multi-grain \(includes whole-grain\)|french or vienna \(includes sourdough\)|italian$|pita, (white, enriched|whole-wheat)|pumpernickel$|raisin, enriched$|cornbread, prepared from recipe, made with low fat|cornbread, dry mix, prepared|banana, prepared from recipe, made with margarine|naan, (plain|whole wheat)|oatmeal$|oat bran$|egg$|crumbs, dry, grated, (plain|seasoned)|stuffing, bread, dry mix, prepared|potato$|cinnamon|chapati or roti, plain|paratha|focaccia|pan dulce|cheese$|sticks, plain|protein \(includes gluten\)$|rice bran$|cracked-wheat|irish soda|boston brown|pound cake type|white wheat|multi-grain, toasted|reduced-calorie, (wheat|white)$|salvadoran))|^cake, (?!.*(angelfood, commercially prepared|chocolate, commercially prepared with chocolate frosting|pound, commercially prepared, butter|sponge, commercially prepared|yellow, commercially prepared, with (chocolate|vanilla) frosting|white, prepared from recipe with coconut frosting|cheesecake, commercially prepared|carrot, dry mix, pudding-type|coffeecake, (cinnamon with crumb topping, commercially prepared, enriched|cheese)|fruitcake, commercially prepared|gingerbread, prepared from recipe|shortcake, biscuit-type, prepared from recipe|snack cakes, (creme-filled, (chocolate with frosting|sponge)|cupcakes, chocolate, with frosting, low-fat)|boston cream pie, commercially prepared|pineapple upside-down|cherry fudge|white, dry mix, special))|^cookies, (?!.*(chocolate chip, commercially prepared, (regular, higher fat, enriched|soft-type)$|chocolate chip, prepared from recipe, made with butter|oatmeal, commercially prepared, (regular|soft-type)$|oatmeal, with raisins$|peanut butter, commercially prepared, regular|sugar, commercially prepared, regular|chocolate sandwich, with creme filling, regular$|vanilla wafers, higher fat|shortbread, commercially prepared, plain|fig bars|graham crackers, plain or honey|gingersnaps|animal crackers|brownies, commercially prepared$|butter, commercially prepared, enriched|fortune|molasses$|vanilla sandwich with creme filling|peanut butter sandwich, regular|ladyfingers, with lemon|coconut macaroon|biscotti|marshmallow, chocolate-coated|fudge, cake-type|raisin, soft-type|sugar wafers with creme filling, regular|chocolate wafers|oatmeal, prepared from recipe, with raisins))|^cookie, (?!chocolate, made with rolled oats|vanilla with caramel)|^crackers, (?!.*(saltines \(includes oyster, soda, soup\)$|standard snack-type, regular$|whole-wheat$|wheat, regular$|cheese, regular$|graham|rye, wafers, plain|matzo, plain|melba toast, plain$|crispbread, rye|cheese, sandwich-type with peanut butter filling|standard snack-type, sandwich, with (cheese|peanut butter) filling|rusk toast|multigrain|water biscuits|toast thins|cream|flavored, fish-shaped|snack, goya|milk$))|cracker, meal|^muffins, (?!.*(blueberry, commercially prepared \(Includes mini-muffins\)|corn, commercially prepared|oat bran$|plain, prepared from recipe, made with low fat|wheat bran, toaster-type with raisins|english|bran|chocolate chip|chocolate$))|muffin, blueberry|^english muffins, (?!plain, enriched, with ca prop \(includes sourdough\)$|plain, toasted|whole-wheat$|mixed-grain|wheat$|raisin-cinnamon)|^pie, (?!.*(apple, commercially prepared, enriched flour|blueberry, commercially prepared|cherry, commercially prepared|pumpkin, commercially prepared|pecan, commercially prepared|lemon meringue, commercially prepared|chocolate creme, commercially prepared|coconut creme, commercially prepared|banana cream, prepared from recipe|peach$|fried pies, fruit|egg custard, commercially prepared|mince|vanilla cream|dutch apple|coconut custard|chocolate mousse))|^pie crust, (?!standard-type, (frozen, ready-to-bake, enriched, baked|prepared from recipe, baked)|cookie-type, prepared from recipe, graham cracker, baked|deep dish)|pie Crust|^pancakes, (?!plain, frozen, ready-to-heat|plain, prepared from recipe|buttermilk, prepared from recipe|blueberry, prepared from recipe|plain, dry mix, complete, prepared|whole-wheat, dry mix, incomplete, prepared|buckwheat)|waffles?, (?!plain, frozen, ready-to-heat, toasted|plain, prepared from recipe|buttermilk, frozen, ready-to-heat, toasted|whole wheat.*toasted|chocolate chip.*)|^rolls, (?!dinner, plain, commercially prepared|hamburger or hotdog, plain|hard \(includes kaiser\)|french$|dinner, whole-wheat|dinner, wheat|hamburger or hot ?dog, (mixed-grain|whole wheat|wheat\/cracked wheat)|dinner, (rye|egg|sweet)|hamburger, whole grain|pumpernickel|dinner, oat bran)|^bagels, (?!plain, enriched, with calcium propionate \(includes onion, poppy, sesame\)$|plain, enriched, with calcium propionate \(includes onion, poppy, sesame\), toasted|cinnamon-raisin$|egg$|oat bran|wheat$|whole grain white|multigrain)|^biscuits, (?!plain or buttermilk, (commercially baked|prepared from recipe|refrigerated dough, higher fat, baked|frozen, baked)|mixed grain)|^doughnuts, (?!cake-type, plain \(includes unsugared, old-fashioned\)|cake-type, plain, (chocolate-coated or frosted|sugared or glazed)|cake-type, chocolate, sugared or glazed|yeast-leavened, glazed, enriched \(includes honey buns\)|yeast-leavened, with (jelly|creme) filling|french crullers)|^danish pastry, (?!cheese$|cinnamon, enriched|fruit, enriched|nut)|^sweet rolls, (?!cinnamon, commercially prepared with raisins|cheese$|cinnamon, refrigerated dough with frosting, baked)|^croissants, (?!butter$|cheese$|apple$)|^croutons, (?!plain|seasoned)|^tortillas, (?!ready-to-bake or -fry, (corn$|flour, refrigerated|flour, shelf stable|whole wheat))|taco shells, baked, without|^french toast, (?!prepared from recipe, made with low fat|frozen, ready-to-heat)|^toaster pastries, (?!fruit \(includes apple, blueberry, cherry, strawberry\)$|brown-sugar-cinnamon|fruit, frosted)|^ice cream cones, (?!sugar, rolled|cake or wafer)|puff pastry, frozen, ready-to-bake$|phyllo dough|popovers, dry|cream puff shell|strudel|tart, |hush puppies.+|wonton wrappers.+x|artificial|keikitos|pastry, pastelitos/i,
  '1900': /dietetic|sugar free|sugar-free|sugarless|low calorie|reduced calorie|reduced sugar|no sugar|dry mix(?!, prepared)|mix, dry|prepared with 2%|rennin|pectin|gums|gelatins, dry|egg custards, dry|^flan, (?!caramel custard, prepared from recipe)|^frostings, (?!chocolate, creamy, ready-to-eat|vanilla, creamy, ready-to-eat|cream cheese-flavor, ready-to-eat|glaze, prepared-from-recipe)|^puddings, (?!.*(chocolate, ready-to-eat$|vanilla, ready-to-eat$|rice, ready-to-eat|tapioca, ready-to-eat$|banana, dry mix, instant, prepared with whole milk|chocolate, dry mix, instant, prepared with whole milk|vanilla, dry mix, (instant|regular), prepared with whole milk|lemon, dry mix, instant, prepared with whole milk|coconut cream, dry mix, instant, prepared with whole milk|chocolate, dry mix, regular, prepared with whole milk))|pudding, |^ice creams, (?!.*(vanilla$|chocolate$|strawberry$|vanilla, rich|french vanilla, soft-serve|vanilla, light$|chocolate, light$|vanilla, light, soft-serve|vanilla, fat free|chocolate, rich|regular, low carbohydrate, vanilla|BREYERS))|^frozen novelties, (?!.*(ice type, (pop$|italian, restaurant-prepared|fruit, no sugar added|lime)|juice type, (orange|juice with cream)|fruit and juice bars|ice cream type, (chocolate or caramel covered, with nuts|vanilla ice cream, light, no sugar added, chocolate coated|sundae, prepackaged)|fudgsicle|ice cream sandwich$))|^frozen yogurts, (?!vanilla, soft-serve|chocolate, soft-serve|chocolate$|flavors other than chocolate$)|^candies, (?!.*(milk chocolate$|milk chocolate, with almonds|milk chocolate coated (peanuts|raisins)|dark chocolate coated coffee|chocolate, dark, (45- ?59|60-69|70-85)% cacao solids|semisweet chocolate$|white chocolate|caramels$|caramels, chocolate-flavor roll|fudge, (chocolate|vanilla), prepared-from-recipe$|fudge, chocolate, with nuts, prepared|gumdrops|hard$|jellybeans|marshmallows|peanut brittle|peanut bar|toffee, prepared|truffles|nougat$|sesame crunch|halavah, plain|butterscotch|carob, unsweetened|sweet chocolate$|chocolate covered, caramel with nuts|praline|taffy|fondant, prepared|crispy bar with peanut butter filling|sweet chocolate coated fondant|honey-combed|gum drops|tamarind|confectioner's coating, (white|yogurt)))|^baking chocolate, (?!unsweetened, squares|mexican)|chocolate, dark, (?!45|60|70)|cocoa, dry powder, (?!unsweetened$|unsweetened, processed with alkali)|chewing gum(?=x)|^desserts, (?!.*(mousse, chocolate, prepared-from-recipe|apple crisp|egg custard, baked|rennin))|^gelatin desserts, (?!dry mix, prepared with water$)|^jams and preserves, (?!apricot$|no sugar)|jams and preserves$(?=x)|^jellies, (?!no sugar)(?=x)|^sweeteners, (?!tabletop, (aspartame|saccharin|sucralose|fructose, dry|stevia)|sugar substitute, granulated, brown)|^sweetener, (?!syrup, agave|herbal extract powder from stevia)|^syrups, (?!.*(maple$|corn, (light|dark|high-fructose)$|table blends, pancake$|table blends, pancake, reduced-calorie|chocolate, fudge-type|malt|sorghum|grenadine|table blends, pancake, with 2% maple$|chocolate, hershey))|^syrup, (?!maple, canadian|cane)|^toppings, (?!butterscotch or caramel|marshmallow cream|nuts in syrup|strawberry|pineapple)|^pie fillings, (?!apple, canned|canned, cherry|blueberry, canned)|fruit butters, apple(?=x)|^sugars, (?!granulated$|brown$|powdered$|maple$)|sugar, turbinado(?=x)|molasses(?=x)|^snacks, (?!fruit leather, (pieces$|rolls$))|milk dessert|topping, |egg custards|chocolate, dark, 45- 59% cacao solids(?=x)/i,
  '2000': /unenriched(?!, (cooked|uncooked)$)|degermed, unenriched|masa, unenriched|whole-grain, (blue|white)|blue|^corn flour, (?!masa, enriched, white|whole-grain, yellow|yellow, masa, enriched)|^cornmeal, (?!degermed, enriched, yellow$|whole-grain, yellow$|yellow, self-rising, degermed, enriched)|^wheat flour, (?!white, all-purpose, enriched, bleached|whole-grain$|white, bread, enriched|white, cake, enriched|white, all-purpose, self-rising, enriched|white, all-purpose, unenriched|whole-grain, soft wheat)|wheat flours|^wheat, (?!durum|sprouted|hard red winter|kamut khorasan, cooked|khorasan)|^rice, (?!.*(white, long-grain, regular, (raw, enriched|enriched, cooked)$|white, long-grain, regular, cooked, enriched, with salt(?=x)|brown, long-grain, (raw|cooked)|brown, medium-grain, (raw|cooked)|white, medium-grain, (raw, enriched|enriched, cooked)$|white, short-grain, enriched, (cooked|uncooked)|white, glutinous, unenriched, (cooked|uncooked)|white, long-grain, parboiled, enriched, (cooked|dry)|white, long-grain, precooked or instant, enriched, (prepared|dry)|white, steamed, chinese restaurant|brown, parboiled, cooked|white, medium-grain, cooked, unenriched))|^noodles, (?!.*(egg, enriched, cooked$|egg, dry, enriched$|chinese, chow mein|japanese, soba, (cooked|dry)|japanese, somen, cooked|egg, spinach, enriched, cooked|flat, crunchy, chinese restaurant|egg, cooked, enriched, with added salt(?=x)))|^pasta, (?!.*(dry, enriched$|cooked, enriched, without added salt|whole-wheat, (dry|cooked)|fresh-refrigerated, plain, (as purchased|cooked)|gluten-free, (corn|brown rice flour|corn and rice flour|rice flour and rice bran extract|corn flour and quinoa flour), cooked|whole grain, 51% whole wheat, remaining enriched semolina, cooked|homemade, made with egg, cooked|fresh-refrigerated, spinach, cooked))|macaroni|^spaghetti, (?!spinach, cooked|protein-fortified, cooked)|semolina, unenriched|sorghum flour, refined|rye flour, (medium|light)|barley malt|triticale|teff, uncooked(?=x)|amaranth grain, uncooked(?=x)|arrowroot flour|corn bran|corn grain|hominy, canned, yellow|millet flour|rice flour, brown(?=x)|vital wheat gluten(?=x)|couscous, dry(?=x)|bulgur, dry(?=x)|buckwheat groats, roasted, dry(?=x)|wild rice, raw(?=x)|quinoa, uncooked(?=x)|barley, (hulled)(?=x)|spelt, uncooked(?=x)|rice noodles, dry(?=x)/i,
  '2100': /light ice cream|yogurt parfait|taco with (beef|chicken), cheese and lettuce, soft(?=x)|bagel, with (ham|breakfast steak)|biscuit, with (ham$|egg and steak|egg and ham|crispy chicken)|croissant, with egg, cheese, and ham|english muffin, with (cheese and sausage|egg, cheese, and sausage)(?=x)|griddle cake sandwich|scrambled egg(?=x)|sundae, (?!hot fudge|caramel|strawberry)|vanilla, light, soft-serve|nachos, with cheese, beans|taco salad with chili|tostada, with (beans and cheese$|beef and cheese)|enchirito|chimichanga, with beef and red|burrito, with (beans and beef|beans, cheese, and beef|beef, cheese, and chili)|frijoles|hush puppies|cheeseburger; (triple|double, regular patty; (double decker|plain))|hamburger; (triple|double, regular patty; plain)|roast beef sandwich, plain(?=x)|submarine sandwich, (?!.*(cold cut|roast beef|tuna|turkey|ham|steak))|fish sandwich, with tartar sauce$(?=x)|crab cake|shrimp, breaded and fried(?=x)|oysters, battered|scallops|clams|miniature cinnamon rolls|danish pastry|cookies, (?!chocolate chip)|fried pie|potato, baked and topped with (cheese sauce and (bacon|chili|broccoli)|sour cream and chives)|potatoes, hashed brown(?=x)|corn on the cob(?=x)|strawberry banana smoothie|fruit smoothie|ice cream sandwich|thick crust(?=x)|chain|chicken, breaded and fried, boneless pieces, plain(?=x)|skin and breading removed|chicken tenders(?=x)|egg, scrambled(?=x)|hotcakes(?=x)|^pizza, (?!cheese topping, (regular|thick|thin) crust, frozen, cooked|pepperoni topping, regular crust, frozen, cooked|meat and vegetable topping, (regular|rising) crust, frozen, cooked|cheese topping, rising crust, frozen, cooked)/i,
  '2200': /dry mix(?!, prepared)|unprepared|frozen, unprepared|^macaroni and cheese, (?!canned, (entree|microwavable)|box mix with cheese sauce, prepared|frozen entree|dry mix, prepared with 2% milk and 80% stick margarine)|macaroni and cheese dinner|macaroni or noodles|pasta mix|^rice and vermicelli mix, (?!.*prepared with 80% margarine$)|^rice mix, (?!.*prepared)|spanish rice mix, dry mix, prepared(?=x)|yellow rice.+unprepared|^turnover, (?!.*(cheese-filled|chicken))|lasagna, (cheese, frozen, unprepared|vegetable, frozen, unprepared)|^ravioli, (?!cheese-filled, canned|meat-filled, with tomato sauce or meat sauce, canned|cheese with tomato sauce, frozen)/i,
  '2500': /formulated|fat-free|fat free|reduced fat|low fat|lowfat|unsalted|without salt|low sodium|lightly salted|made with (partially|enriched)|multigrain(?!.*(tortilla chips|rice cakes))|air-popped, white|microwave, (low fat|94% fat free)|(?:^|, )popcorn, (?!air-popped$|oil-popped, microwave, regular flavor|caramel-coated, (with|without) peanuts|cheese-flavor|microwave, regular \(butter\) flavor|home-prepared, oil-popped, unsalted|sugar syrup|oil-popped, white popcorn, salt added)|(?:^|, )potato chips, (?!.*(plain, salted$|barbecue-flavor$|sour-cream-and-onion-flavor$|made from dried potatoes, plain$|plain, made with partially hydrogenated soybean oil, salted|cheese-flavor|made from dried potatoes \(preformed\), multigrain|lattice))|(?:^|, )pretzels, (?!hard, plain, salted|soft$|hard, whole-wheat|hard, confectioner's coating, chocolate|soft, unsalted)|(?:^|, )tortilla chips, (?!plain, white corn, salted|nacho(-flavor| cheese)$|ranch-flavor|taco-flavor|yellow, plain, salted|low fat, baked)|corn-based, extruded, (?!chips, (plain|barbecue-flavor)$|puffs or twists, cheese-flavor$|onion-flavor|cones, plain)|rice cakes?, (?!brown rice, plain$|brown rice, (multigrain|buckwheat|sesame seed|corn)$)|granola bars?, (?!hard, plain|soft, uncoated, (plain|chocolate chip|peanut butter|raisin)$|soft, coated, milk chocolate coating, (peanut butter|chocolate chip)|hard, (almond|chocolate chip|peanut butter)|oats, fruits and nuts)|trail mix, (?!regular$|regular, with chocolate chips, salted nuts and seeds|tropical)|beef (jerky|sticks)(?=x)|pork skins(?=x)|banana chips(?=x)|sesame sticks.+unsalted|oriental mix(?=x)|crisped rice bar, (?!chocolate chip|almond)|fruit leather(?=x)|vegetable chips, (?!made from garden)|sweet potato chips, unsalted|plantain chips, (?!salted)|pita chips(?=x)|bagel chips(?=x)|breakfast bars?(?=x)|cornnuts, (?!plain|barbecue)|taro chips|yucca|brown rice chips|pepperoni|soy chips|potato sticks(?=x)|cheese puffs and twists.+|shrimp cracker|tortilla chips, low fat, (?!baked)|candy (rolls|bits)|peas, roasted|yogurt chips|M&M|farley|kraft|keebler|kellogg|nutri-grain|general mills|pepperidge|sunkist|betty|quaker|frito|utz|pringles|doritos|tostitos|lay's|rold gold|chex mix(?=x)/i,
  '3600': /kids|children/i,
}

/** Staples that the broad drop rules above would otherwise catch. Matched against the whole description. */
const FORCE_KEEP = new RegExp(
  '^(' +
    [
      '(Peaches|Pears|Pineapple), canned, juice pack, solids and liquids',
      'Fruit cocktail, \\(peach and pineapple and pear and grape and cherry\\), canned, juice pack, solids and liquids',
      'Sauerkraut, canned, solids and liquids',
      'Plums, dried \\(prunes\\), uncooked',
      'Coriander \\(cilantro\\) leaves, raw',
      'Alcoholic beverage, liqueur, coffee, 53 proof',
      'Alcoholic beverage, liqueur, coffee with cream, 34 proof',
      'Gelatin desserts, dry mix, prepared with water',
      'Shortening, vegetable, household, composite',
      'Veggie burgers or soyburgers, unprepared',
      'Beverages, Cocoa mix, powder, prepared with water',
      'Soup, ramen noodle, any flavor, dry',
      'Sweeteners, tabletop, saccharin \\(sodium saccharin\\)',
      'Egg, whole, dried',
      'Sweet potato, raw, unprepared',
      'Waffles, plain, frozen, ready -to-heat, toasted',
      'Bread, cornbread, prepared from recipe, made with low fat \\(2%\\) milk',
      'Potsticker or wonton, pork and vegetable, frozen, unprepared',
      'Cereals, farina, enriched, assorted brands including CREAM OF WHEAT, quick \\(1-3 minutes\\), cooked with water, without salt',
      'Beans, (black|pinto|kidney, red|navy|white), mature seeds, canned, solids and liquids',
      'Pork, cured, bacon, pre-sliced, cooked, pan-fried',
      'Frankfurter, beef, unheated',
      'Bread, banana, prepared from recipe, made with margarine',
      'Fish, salmon, chinook, smoked',
      'Potatoes, hash brown, frozen, plain, prepared, pan fried in canola oil',
    ].join('|') +
    ')$',
  'i',
)

/**
 * True when NAME_BY_DESC names exactly this one description (a pattern with no
 * wildcards or alternatives): a hand-picked staple, which outranks the broad drop rules.
 */
function handPicked(desc) {
  for (const [re, to] of NAME_BY_DESC) {
    if (re.test(desc)) return typeof to === 'string' && !/[()|.*+?[\]]/.test(re.source.replace(/\\./g, ''))
  }
  return false
}

function selectable(food) {
  if (!(food.g in GROUP_QUOTA)) return 'group'
  if (BRAND_KEEP[food.id] ?? BRAND_KEEP[Number(food.id)]) return null
  if (FORCE_KEEP.test(food.d)) return null
  if (handPicked(food.d)) return null
  if (isBrand(food.d)) return 'brand'
  if (DROP_ANY.test(food.d)) return 'obscure'
  const extra = DROP_BY_GROUP[food.g]
  if (extra && extra.test(food.d)) return 'obscure'
  return null
}

/**
 * Energy sanity check. Atwater general factors: 4 kcal/g protein and carbohydrate,
 * 9 kcal/g fat, 7 kcal/g alcohol. Returns a reason to skip the food, or null.
 */
function energyProblem(n) {
  if (n.kcal === undefined) return 'no-energy'
  if (n.p === undefined || n.c === undefined || n.f === undefined) return 'no-macros'
  const implied = 4 * n.p + 4 * n.c + 9 * n.f + 7 * (n.alc ?? 0)
  const diff = Math.abs(n.kcal - implied)
  if (diff > 40 && diff > 0.25 * n.kcal) return 'energy-mismatch'
  return null
}

// ------------------------------------------------------------------ rename

/** Split on commas that are not inside parentheses. */
function splitTop(text) {
  const out = []
  let depth = 0
  let cur = ''
  for (const ch of text) {
    if (ch === '(') depth++
    if (ch === ')') depth = Math.max(0, depth - 1)
    if (ch === ',' && depth === 0) {
      out.push(cur)
      cur = ''
    } else cur += ch
  }
  out.push(cur)
  return out.map((s) => s.trim()).filter(Boolean)
}

const COOK_METHOD = /^(boiled|roasted|braised|broiled|grilled|pan-fried|pan-broiled|baked|fried|stewed|simmered|steamed|microwaved|stir-fried|pan-browned|rotisserie|hard-boiled|poached|scrambled|omelet|deep-fried|oven-roasted|breaded and fried|sauteed|toasted|candied|baked in skin|conventional oven|oven-heated|heated)\b/i

/** Segments that say nothing a person would type. Each entry: [pattern, replacement]. */
const SEGMENT_RULES = [
  [/^(all (commercial )?varieties|all grades|all areas|all classes|all types|all|year round average|mature seeds?|immature seeds|broilers? or fryers|meat only|separable lean and fat|fluid|salad or cooking|commercially prepared|commercial|ready-to-eat|ready-to-serve|ready-to-drink|ready to drink|enriched|unenriched|not fortified|fortified|domestic|includes skin|drained solids|drained|nfs|ripe|unheated|shelf stable|regular pack|distilled|generic|with ca prop|with calcium propionate|restaurant-prepared|higher fat|standard-type|standard snack-type|cake-type(?=x)|retail|uncreamed|large or small curd|refined|composite|stick|plain or honey|tabletop|home-prepared|home prepared|prepared-from-recipe|prepared from recipe|frozen, ready-to-heat|ready-to-heat|ready-to-bake or -fry|canned or bottled|boneless(?=x)|domesticated|America's Beef Roast|lip-on|lip off|uncoated)$/i, ''],
  [/^trimmed to .*fat$/i, ''],
  [/^(choice|select|prime)$/i, ''],
  [/^separable lean only$/i, 'lean only'],
  [/^meat and skin( with breading)?$/i, 'with skin'],
  [/^without (added )?salt( added)?$/i, ''],
  [/^(cooked )?without salt$/i, ''],
  [/^with (added )?salt( added)?$/i, 'salted'],
  [/^salt added( in processing)?$/i, ''],
  [/^salt not added in processing$/i, ''],
  [/^with added (vitamin|vitamins) .*$/i, ''],
  [/^with added vitamin A and vitamin D( \(fat free or skim\))?$/i, ''],
  [/^without added ascorbic acid.*$/i, ''],
  [/^(\d+)% lean meat ?\/ ?\d+% fat$/i, '$1% lean'],
  [/^(\d+)% lean ?\/ ?\d+% fat$/i, '$1% lean'],
  [/^prepared with (tap |distilled |boiling )?water.*$/i, ''],
  [/^cooked with water.*$/i, 'cooked with water'],
  [/^prepared with equal volume water$/i, 'prepared'],
  [/^made with enriched flour$/i, ''],
  [/^enriched flour$/i, ''],
  [/^made with (butter|low fat \(2%\) milk)$/i, ''],
  [/^(bleached|unbleached)$/i, ''],
  [/^with skin$/i, 'with skin'],
  [/^flesh and skin$/i, 'with skin'],
  [/^cooked in skin$/i, ''],
  [/^flesh$/i, ''],
]

function cleanSegments(desc, head) {
  let d = desc
    .replace('rib, small end (ribs 10-12)', 'ribeye (rib, small end)')
    .replace(/\s*\((includes?|including|may|most common)\b[^)]*\)/gi, '')
    .replace(/;/g, ',')
    .replace(/\s+/g, ' ')
  let segs = splitTop(d)
  const out = []
  for (let i = 0; i < segs.length; i++) {
    let s = segs[i]
    if (i === 0) {
      out.push(s)
      continue
    }
    if (/^\d+% fat$/.test(s) && /% lean/.test(out[out.length - 1] ?? '')) continue
    if (/^regular$/i.test(s) && !/beer|cola|soda/i.test(desc)) continue
    if (/^fresh$/i.test(s) && /^(pork|egg|fish|beef|chicken|turkey|lamb|veal|crustaceans|mollusks)$/i.test(head)) continue
    if (/^whole$/i.test(s) && /^(turkey|chicken)$/i.test(head) && i + 1 < segs.length) continue
    if (/^raw$/i.test(s) && /^(nuts|seeds|spices|oil)$/i.test(head)) {
      out.push('raw')
      continue
    }
    for (const [re, to] of SEGMENT_RULES) {
      if (re.test(s)) {
        s = s.replace(re, to)
        break
      }
    }
    if (s) out.push(s)
  }
  // "cooked, roasted" -> "roasted"; "cooked, dry heat" -> "cooked"
  const merged = []
  for (let i = 0; i < out.length; i++) {
    const s = out[i]
    const next = out[i + 1]
    if (/^cooked$/i.test(s) && next && /^(dry heat|moist heat)$/i.test(next)) {
      merged.push('cooked')
      i++
    } else if (/^cooked$/i.test(s) && next && COOK_METHOD.test(next)) {
      continue
    } else merged.push(s)
  }
  return merged
}

const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s)
const lower1 = (s) => (/^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s)
const joinName = (head, rest) => cap([head, ...rest].filter(Boolean).join(', '))

/** A segment that describes preparation or state rather than the kind of food. */
const STATE = /^(raw|cooked|boiled|baked|canned|frozen|dried|dry|roasted|fried|braised|broiled|grilled|stewed|steamed|microwaved|toasted|prepared|plain|whole|ground|uncooked|sweetened|unsweetened|salted|unsalted|lean only|with |without |sliced|chopped|peeled|pan-|stir-|hard-boiled|poached|scrambled|omelet|lowfat|low fat|nonfat|fat free|fat-free|reduced|light|lite|bone-in|boneless|skinless|rotisserie|cured|smoked|pickled|breaded|simmered|heated|oven-|chilled|bottled|instant|brewed|homemade|sauteed|candied|patty|patties|crumbles|loaf|cooked with|\d)/i

/** Category words USDA puts first that people never type. */
const DROP_HEADS = new Set([
  'nuts', 'seeds', 'spices', 'beverages', 'fish', 'mollusks', 'crustaceans', 'snacks', 'candies', 'cereals',
  'cereals ready-to-eat', 'fast foods', 'fast food', 'alcoholic beverage', 'alcoholic beverages', 'desserts',
  'frozen novelties', 'leavening agents', 'sweeteners', 'sweetener', 'game meat', 'tomato products',
])

/** Heads that read better after their variety: "Cheese, cheddar" -> "Cheddar cheese". */
const COMPOSE = {
  cheese: 'cheese', oil: 'oil', bread: 'bread', lettuce: 'lettuce', sauce: 'sauce', soup: 'soup', gravy: 'gravy',
  rolls: 'rolls', bagels: 'bagel', muffins: 'muffin', 'english muffins': 'English muffin', crackers: 'crackers',
  cookies: 'cookies', cake: 'cake', pie: 'pie', doughnuts: 'doughnut', pancakes: 'pancakes', waffles: 'waffle',
  tortillas: 'tortilla', syrups: 'syrup', sugars: 'sugar', puddings: 'pudding', 
   noodles: 'noodles', 'wheat flour': 'wheat flour', rice: 'rice', mushrooms: 'mushrooms',
  onions: 'onions', cabbage: 'cabbage', 'danish pastry': 'danish pastry', 'sweet rolls': 'sweet roll', croissants: 'croissant',
  'pie fillings': 'pie filling', frostings: 'frosting', toppings: 'topping', popcorn: 'popcorn',
  pretzels: 'pretzels', 'potato chips': 'potato chips', 'tortilla chips': 'tortilla chips', salami: 'salami',
  bologna: 'bologna', frankfurter: 'frankfurter', bratwurst: 'bratwurst', sausage: 'sausage', 'salad dressing': 'dressing',
  tea: 'tea', wine: 'wine', beer: 'beer', vinegar: 'vinegar', pickles: 'pickles',
  cherries: 'cherries', grapes: 'grapes', beans: 'beans', peas: 'peas', lentils: 'lentils', squash: 'squash', peppers: 'peppers',
  melons: 'melon', margarine: 'margarine', 'toaster pastries': 'toaster pastry', biscuits: 'biscuit',
  tofu: 'tofu', mayonnaise: 'mayonnaise', 'trail mix': 'trail mix',
}

/** Plural or clumsy heads that only need rewording: "Ice creams, vanilla" -> "Ice cream, vanilla". */
const HEAD_RENAME = {
  'ice creams': 'Ice cream', 'frozen yogurts': 'Frozen yogurt', 'jams and preserves': 'Jam', 'fruit butters': 'Fruit butter',
  'egg custards': 'Egg custard', 'gelatin desserts': 'Gelatin dessert', 'milk shakes': 'Milkshake', 'ice cream cones': 'Ice cream cone',
  'taco shells': 'Taco shell', 'tostada shells': 'Tostada shell', 'cinnamon buns': 'Cinnamon bun', 'corn dogs': 'Corn dog',
  'egg rolls': 'Egg roll', 'snack': 'Snack',
}

/** Varieties that are already a complete name, so the head is not appended ("Fig bars", not "Fig bars cookies"). */
const ALREADY_NOUN = /(crackers|bars|wafers|snaps|fingers|toast|biscuits|sticks|crullers|brownies|shortbread|biscotti|saltines|pies|pan dulce|chapati|paratha|focaccia)\b/i

/**
 * Exact renames for well-known foods where the rules would give something clumsy.
 * [pattern, replacement]; null means "use the general rules", false means "drop this record".
 */
const NAME_BY_DESC = [
  [/^Chicken, broilers or fryers, (\w+), rotisserie, original seasoning, meat only, cooked$/, 'Rotisserie chicken $1'],
  [/^Chicken, broilers or fryers, (\w+), rotisserie, original seasoning, meat and skin, cooked$/, 'Rotisserie chicken $1, with skin'],
  [/^Tomato products, canned, (paste|puree|sauce), with salt added$/, false],
  [/^Fast Foods, Fried Chicken, (\w+), meat and skin (and|with) breading$/, 'Fried chicken $1, with skin and breading (fast food)'],
  [/^Frozen novelties, ice type, pop$/, 'Ice pop (popsicle)'],
  [/^Frozen novelties, ice type, italian, restaurant-prepared$/, 'Italian ice'],
  [/^Frozen novelties, ice type, lime$/, 'Ice pop, lime'],
  [/^Frozen novelties, juice type, orange$/, 'Frozen juice bar, orange'],
  [/^Frozen novelties, juice type, juice with cream$/, 'Frozen juice bar with cream'],
  [/^Frozen novelties, ice cream type, chocolate or caramel covered, with nuts$/, 'Ice cream bar, chocolate or caramel covered, with nuts'],
  [/^Frozen novelties, ice cream type, sundae, prepackaged$/, 'Ice cream sundae, prepackaged'],
  [/^Frozen novelties, fruit and juice bars$/, 'Fruit and juice bar, frozen'],
  [/^Noodles, japanese, (soba|somen), (cooked|dry)$/, '$1 noodles, $2'],
  [/^Noodles, chinese, chow mein$/, 'Chow mein noodles'],
  [/^Pasta, fresh-refrigerated, (plain|spinach), cooked$/, 'Pasta, fresh, $1, cooked'],
  [/^Pasta, fresh-refrigerated, (plain|spinach), as purchased$/, 'Pasta, fresh, $1, uncooked'],
  [/^Candies, chocolate covered, caramel with nuts$/, 'Chocolate covered caramel with nuts'],
  [/^Cake, chocolate, commercially prepared with chocolate frosting.*$/, 'Chocolate cake with chocolate frosting'],
  [/^Cake, yellow, commercially prepared, with (chocolate|vanilla) frosting.*$/, 'Yellow cake with $1 frosting'],
  [/^Cake, pound, commercially prepared, butter.*$/, 'Pound cake'],
  [/^Cake, snack cakes, creme-filled, (chocolate with frosting|sponge)$/, 'Snack cake, creme-filled, $1'],
  [/^Cake, (cherry fudge|snack cakes.*low-fat).*$/, false],
  [/^Pie, fried pies, fruit$/, 'Fried fruit pie'],
  [/^Cream puff, eclair, custard or cream filled, iced$/, 'Eclair, custard or cream filled, iced'],
  [/^Muffins, blueberry, commercially prepared.*$/, 'Blueberry muffin'],
  [/^Pancakes,? plain, (frozen, ready-to-heat.*|prepared from recipe)$/, 'Pancakes, plain'],
  [/^Waffles, plain, frozen, ready ?-to-heat, toasted$/, 'Waffle, plain, frozen, toasted'],
  [/^Potsticker or wonton, pork and vegetable, frozen, unprepared$/, 'Potstickers or wontons, pork and vegetable, frozen'],
  [/^Waffles, plain, prepared from recipe$/, 'Waffle, plain, homemade'],
  [/^Egg, whole, raw, fresh$/, 'Egg, whole, raw'],
  [/^Egg, white, raw, fresh$/, 'Egg white, raw'],
  [/^Egg, yolk, raw, fresh$/, 'Egg yolk, raw'],
  [/^Egg, whole, cooked, (.*)$/, 'Egg, $1'],
  [/^Milk, whole, 3.25% milkfat, with added vitamin D$/, 'Whole milk'],
  [/^Milk, whole, 3.25% milkfat, without added vitamin A and vitamin D$/, null],
  [/^Milk, reduced fat, fluid, 2% milkfat, with added vitamin A and vitamin D$/, 'Reduced fat milk, 2%'],
  [/^Milk, lowfat, fluid, 1% milkfat, with added vitamin A and vitamin D$/, 'Lowfat milk, 1%'],
  [/^Milk, nonfat, fluid, with added vitamin A and vitamin D \(fat free or skim\)$/, 'Skim milk, nonfat'],
  [/^Milk, buttermilk, fluid, cultured, lowfat$/, 'Buttermilk, lowfat'],
  [/^Milk, chocolate, fluid, commercial, whole, with added vitamin A and vitamin D$/, 'Chocolate milk, whole'],
  [/^Milk, chocolate, fluid, commercial, reduced fat, with added vitamin A and vitamin D$/, 'Chocolate milk, reduced fat'],
  [/^Milk, chocolate, lowfat, with added vitamin A and vitamin D$/, 'Chocolate milk, lowfat'],
  [/^Milk, canned, condensed, sweetened$/, 'Sweetened condensed milk'],
  [/^Milk, canned, evaporated, with added vitamin A$/, 'Evaporated milk'],
  [/^Milk, canned, evaporated, nonfat.*$/, 'Evaporated milk, nonfat'],
  [/^Milk shakes, thick (vanilla|chocolate)$/, 'Milkshake, $1'],
  [/^Yogurt, Greek, plain, nonfat.*$/, 'Greek yogurt, plain, nonfat'],
  [/^Yogurt, Greek, plain, lowfat$/, 'Greek yogurt, plain, lowfat'],
  [/^Yogurt, Greek, plain, whole milk$/, 'Greek yogurt, plain, whole milk'],
  [/^Yogurt, Greek, (.*)$/, 'Greek yogurt, $1'],
  [/^Butter, salted$/, 'Butter, salted'],
  [/^Butter, without salt$/, 'Butter, unsalted'],
  [/^Butter, whipped, with salt$/, 'Butter, whipped'],
  [/^Butter, Clarified butter \(ghee\)$/, 'Ghee (clarified butter)'],
  [/^Cheese, pasteurized process, American, fortified with vitamin D$/, null],
  [/^Cheese, pasteurized process, American, without added vitamin D$/, 'American cheese'],
  [/^Cheese, pasteurized process, (swiss|cheddar or American, low sodium)$/, null],
  [/^Cheese, cream$/, 'Cream cheese'],
  [/^Cheese, cream, fat free$/, 'Cream cheese, fat free'],
  [/^Cheese, cream, low fat$/, 'Cream cheese, low fat'],
  [/^Cheese, cottage, creamed, large or small curd$/, 'Cottage cheese, creamed (4% fat)'],
  [/^Cheese, cottage, lowfat, (\d)% milkfat$/, 'Cottage cheese, lowfat ($1%)'],
  [/^Cheese, cottage, nonfat, uncreamed, dry, large or small curd$/, 'Cottage cheese, nonfat'],
  [/^Cheese, mozzarella, whole milk$/, 'Mozzarella cheese, whole milk'],
  [/^Cheese, mozzarella, part skim milk$/, 'Mozzarella cheese, part skim'],
  [/^Cheese, mozzarella, low moisture, part-skim$/, 'Mozzarella cheese, low moisture, part skim'],
  [/^Cheese, mozzarella, whole milk, low moisture$/, 'Mozzarella cheese, low moisture, whole milk'],
  [/^Cheese, ricotta, whole milk$/, 'Ricotta cheese, whole milk'],
  [/^Cheese, ricotta, part skim milk$/, 'Ricotta cheese, part skim'],
  [/^Cheese, goat, (soft|hard|semisoft) type$/, 'Goat cheese, $1'],
  [/^Cream, fluid, heavy whipping$/, 'Heavy whipping cream'],
  [/^Cream, fluid, light whipping$/, 'Light whipping cream'],
  [/^Cream, fluid, half and half$/, 'Half and half'],
  [/^Cream, fluid, light \(coffee cream or table cream\)$/, 'Light cream (coffee cream)'],
  [/^Cream, whipped, cream topping, pressurized$/, 'Whipped cream, pressurized'],
  [/^Cream, sour, cultured$/, 'Sour cream'],
  [/^Cream, sour, reduced fat, cultured$/, 'Sour cream, reduced fat'],
  [/^Sour cream, (.*)$/, 'Sour cream, $1'],
  [/^Cream substitute, liquid, with lauric acid oil and sodium caseinate$/, 'Coffee creamer, liquid'],
  [/^Cream substitute, (powdered|liquid, light)$/, 'Coffee creamer, $1'],
  [/^Cream substitute, flavored, (liquid|powdered)$/, 'Coffee creamer, flavored, $1'],
  [/^Game meat, deer, ground, cooked, pan-broiled$/, 'Venison (deer), ground, pan-broiled'],
  [/^Game meat, deer, cooked, roasted$/, 'Venison (deer), roasted'],
  [/^Game meat, deer, loin, separable lean only, 1" steak, cooked, broiled$/, 'Venison (deer) loin steak, broiled'],
  [/^Game meat, bison, ground, cooked, pan-broiled$/, 'Bison, ground, pan-broiled'],
  [/^Beverages, Cocoa mix, powder, prepared with water$/, 'Hot chocolate (cocoa mix), prepared with water'],
  [/^Gelatin desserts, dry mix, prepared with water$/, 'Gelatin dessert (Jell-O type), prepared'],
  [/^Shortening, vegetable, household, composite$/, 'Shortening, vegetable'],
  [/^(Peaches|Pears|Pineapple), canned, juice pack, solids and liquids$/, '$1, canned in juice'],
  [/^Fruit cocktail, .*juice pack, solids and liquids$/, 'Fruit cocktail, canned in juice'],
  [/^Sauerkraut, canned, solids and liquids$/, 'Sauerkraut, canned'],
  [/^Cheese, goat, (soft|hard|semisoft) type$/, 'Goat cheese, $1'],
  [/^Cheese, monterey$/, 'Monterey Jack cheese'],
  [/^Cheese, monterey, low fat$/, 'Monterey Jack cheese, low fat'],
  [/^Cheese, Mexican blend$/, 'Mexican blend cheese, shredded'],
  [/^Egg, whole, dried$/, 'Egg, whole, dried (powdered egg)'],
  [/^Alcoholic beverage, liqueur, coffee, 53 proof$/, 'Coffee liqueur, 53 proof'],
  [/^Sweeteners, tabletop, saccharin.*$/, 'Saccharin sweetener'],
  [/^Beans, (black|pinto|navy|white), mature seeds, canned, solids and liquids$/, '$1 beans, canned, with liquid'],
  [/^Beans, kidney, red, mature seeds, canned, solids and liquids$/, 'Kidney beans, red, canned, with liquid'],
  [/^Olives, ripe, canned \(jumbo-super colossal\)$/, false],
  [/^Chickpeas \(garbanzo beans, bengal gram\), mature seeds, canned, (solids and liquids|drained, rinsed in tap water)$/, false],
  [/^Frankfurter, beef, unheated$/, 'Hot dog (frankfurter), beef'],
  [/^Frankfurter, (beef|turkey|chicken|pork|meat|beef and pork)$/, 'Hot dog (frankfurter), $1'],
  [/^Chicken, broilers? or fryers, breast, skinless, boneless, meat only, raw$/, 'Chicken breast, skinless, boneless, raw'],
  [/^Chicken, broilers? or fryers, breast, skinless, boneless, meat only, cooked, grilled$/, 'Chicken breast, skinless, boneless, grilled'],
  [/^Chicken, broilers or fryers, meat only, (raw|roasted|stewed|fried)$/, 'Chicken meat, $1'],
  [/^Chicken, broilers or fryers, meat only, cooked, (.*)$/, 'Chicken meat, $1'],
  [/^Chicken, broilers or fryers, meat and skin, raw$/, 'Chicken, whole, with skin, raw'],
  [/^Chicken, broilers or fryers, meat and skin, cooked, (roasted|stewed)$/, 'Chicken, whole, with skin, $1'],
  [/^Chicken, broilers or fryers, rotisserie, original seasoning, (\w+), meat only, cooked$/, 'Rotisserie chicken $1'],
  [/^Chicken, broilers or fryers, rotisserie, original seasoning, (\w+), meat and skin, cooked$/, 'Rotisserie chicken $1, with skin'],
  [/^Turkey, whole, meat only, cooked, roasted$/, 'Turkey meat, roasted'],
  [/^Turkey, whole, meat and skin, cooked, roasted$/, 'Turkey, whole, with skin, roasted'],
  [/^Pork, cured, bacon, cooked, pan-fried$/, 'Bacon, pan-fried'],
  [/^Pork, cured, bacon, cooked, baked$/, 'Bacon, baked'],
  [/^Pork, cured, bacon, cooked, microwaved$/, 'Bacon, microwaved'],
  [/^Pork, cured, bacon, pre-sliced, cooked, pan-fried$/, 'Bacon, pan-fried'],
  [/^Pork, cured, ham, boneless, extra lean and regular, roasted$/, 'Ham, cured, roasted'],
  [/^Pork, cured, ham, boneless, extra lean and regular, unheated$/, 'Ham, cured'],
  [/^Pork, cured, ham, whole, separable lean and fat, roasted$/, 'Ham, cured, whole, roasted'],
  [/^Pork, cured, ham, whole, separable lean only, roasted$/, 'Ham, cured, whole, lean only, roasted'],
  [/^Canadian bacon, cooked, pan-fried$/, 'Canadian bacon, pan-fried'],
  [/^Pork, fresh, ground, cooked$/, 'Ground pork, cooked'],
  [/^Pork, fresh, ground, raw$/, 'Ground pork, raw'],
  [/^Rice, white, long-grain, regular, enriched, cooked$/, 'White rice, cooked'],
  [/^Rice, white, long-grain, regular, raw, enriched$/, 'White rice, dry'],
  [/^Rice, brown, long-grain, cooked.*$/, 'Brown rice, cooked'],
  [/^Rice, brown, long-grain, raw.*$/, 'Brown rice, dry'],
  [/^Rice, white, (medium|short)-grain, enriched, cooked$/, 'White rice, $1-grain, cooked'],
  [/^Rice, white, (medium|short)-grain, (raw, enriched|enriched, uncooked)$/, 'White rice, $1-grain, dry'],
  [/^Rice, brown, medium-grain, (cooked|raw).*$/, 'Brown rice, medium-grain, $1'],
  [/^Rice, white, glutinous, unenriched, cooked$/, 'Sticky rice, glutinous, cooked'],
  [/^Rice, white, glutinous, unenriched, uncooked$/, 'Sticky rice, glutinous, dry'],
  [/^Rice, white, long-grain, parboiled, enriched, (cooked|dry)$/, 'White rice, parboiled, $1'],
  [/^Rice, white, long-grain, precooked or instant, enriched, prepared$/, 'White rice, instant, cooked'],
  [/^Rice, white, long-grain, precooked or instant, enriched, dry$/, 'White rice, instant, dry'],
  [/^Rice, white, steamed, Chinese restaurant$/, 'White rice, steamed (Chinese restaurant)'],
  [/^Wild rice, (cooked|raw)$/, 'Wild rice, $1'],
  [/^Pasta, cooked, enriched, without added salt$/, 'Pasta, cooked'],
  [/^Pasta, dry, enriched$/, 'Pasta, dry'],
  [/^Pasta, whole-wheat, (dry|cooked).*$/, 'Pasta, whole-wheat, $1'],
  [/^Noodles, egg, enriched, cooked$/, 'Egg noodles, cooked'],
  [/^Noodles, egg, dry, enriched$/, 'Egg noodles, dry'],
  [/^Cereals, oats, regular and quick, not fortified, dry$/, 'Oats, rolled, dry (oatmeal)'],
  [/^Cereals, oats, regular and quick, unenriched, cooked with water.*without salt$/, 'Oatmeal, cooked with water'],
  [/^Cereals, oats, instant, fortified, plain, prepared with water.*$/, 'Oatmeal, instant, cooked with water'],
  [/^Oats(?: \(Includes.*)?$/, 'Oats, whole grain, raw'],
  [/^Cereals, corn grits, (white|yellow), regular and quick, enriched, cooked with water, without salt$/, 'Grits, $1, cooked with water'],
  [/^Cereals, farina, enriched, assorted brands.*cooked with water, without salt$/, 'Farina (cream of wheat), cooked with water'],
  [/^Cereals ready-to-eat, granola, homemade$/, 'Granola, homemade'],
  [/^Cereals ready-to-eat, wheat, shredded, plain, sugar and salt free$/, 'Shredded wheat cereal, plain'],
  [/^Bread, white, commercially prepared.*toasted$/, 'White bread, toasted'],
  [/^Bread, white, commercially prepared.*$/, 'White bread'],
  [/^Bread, whole-wheat, commercially prepared, toasted$/, 'Whole-wheat bread, toasted'],
  [/^Bread, whole-wheat, commercially prepared$/, 'Whole-wheat bread'],
  [/^Bread, wheat$/, 'Wheat bread'],
  [/^Bread, wheat, toasted$/, 'Wheat bread, toasted'],
  [/^Bread, rye$/, 'Rye bread'],
  [/^Bread, rye, toasted$/, 'Rye bread, toasted'],
  [/^Bread, multi-grain \(includes whole-grain\)$/, 'Multi-grain bread'],
  [/^Bread, multi-grain, toasted.*$/, 'Multi-grain bread, toasted'],
  [/^Bread, french or vienna \(includes sourdough\)$/, 'French or sourdough bread'],
  [/^Bread, french or vienna, toasted.*$/, 'French or sourdough bread, toasted'],
  [/^Bread, Italian$/, 'Italian bread'],
  [/^Bread, pita, white, enriched$/, 'Pita bread, white'],
  [/^Bread, pita, whole-wheat$/, 'Pita bread, whole-wheat'],
  [/^Bread, crumbs, dry, grated, (plain|seasoned)$/, 'Breadcrumbs, dry, $1'],
  [/^Bread, stuffing, bread, dry mix, prepared$/, 'Bread stuffing, prepared'],
  [/^Bread, cornbread, .*$/, 'Cornbread'],
  [/^Bread, banana, .*$/, 'Banana bread'],
  [/^Bread, naan, plain.*$/, 'Naan bread, plain'],
  [/^Bread, naan, whole wheat.*$/, 'Naan bread, whole wheat'],
  [/^Bread, chapati or roti, plain.*$/, 'Chapati or roti, plain'],
  [/^Bread, paratha.*$/, 'Paratha, whole wheat'],
  [/^Rolls, hamburger or hotdog, plain$/, 'Hamburger or hot dog bun, plain'],
  [/^Rolls, hamburger or hot ?dog, (.*)$/, 'Hamburger or hot dog bun, $1'],
  [/^Rolls, dinner, plain, commercially prepared.*$/, 'Dinner roll, plain'],
  [/^Rolls, dinner, (.*)$/, 'Dinner roll, $1'],
  [/^Rolls, hard.*$/, 'Kaiser roll (hard roll)'],
  [/^Bagels, plain, enriched, with calcium propionate \(includes onion, poppy, sesame\)$/, 'Bagel, plain'],
  [/^Bagels, plain, enriched, with calcium propionate \(includes onion, poppy, sesame\), toasted$/, 'Bagel, plain, toasted'],
  [/^English muffins, plain, enriched, with ca prop.*$/, 'English muffin, plain'],
  [/^English muffins, plain, toasted.*$/, 'English muffin, plain, toasted'],
  [/^Tortillas, ready-to-bake or -fry, corn$/, 'Tortilla, corn'],
  [/^Tortillas, ready-to-bake or -fry, flour, refrigerated$/, 'Tortilla, flour'],
  [/^Tortillas, ready-to-bake or -fry, flour, shelf stable$/, null],
  [/^Tortillas, ready-to-bake or -fry, whole wheat$/, 'Tortilla, whole wheat'],
  [/^Cookies, chocolate sandwich, with creme filling, regular$/, 'Chocolate sandwich cookies with creme filling (Oreo type)'],
  [/^Cookies, chocolate chip, commercially prepared, regular, higher fat, enriched$/, 'Chocolate chip cookies'],
  [/^Cookies, chocolate chip, commercially prepared, soft-type$/, 'Chocolate chip cookies, soft'],
  [/^Cookies, chocolate chip, prepared from recipe, made with butter$/, 'Chocolate chip cookies, homemade'],
  [/^Cookies, brownies, commercially prepared$/, 'Brownie'],
  [/^Cookies, graham crackers, plain or honey.*$/, 'Graham crackers'],
  [/^Crackers, saltines.*$/, 'Saltine crackers'],
  [/^Crackers, standard snack-type, regular$/, 'Snack crackers (Ritz type)'],
  [/^Cake, cheesecake commercially prepared$/, 'Cheesecake'],
  [/^Doughnuts, yeast-leavened, glazed, enriched.*$/, 'Doughnut, glazed'],
  [/^Doughnuts, cake-type, plain \(includes.*$/, 'Doughnut, cake-type, plain'],
  [/^Doughnuts, cake-type, plain, (.*)$/, 'Doughnut, cake-type, $1'],
  [/^Doughnuts, cake-type, chocolate, sugared or glazed$/, 'Doughnut, cake-type, chocolate, glazed'],
  [/^Doughnuts, yeast-leavened, with (jelly|creme) filling$/, 'Doughnut, $1 filled'],
  [/^Leavening agents, baking powder.*$/, 'Baking powder'],
  [/^Leavening agents, baking soda$/, 'Baking soda'],
  [/^Leavening agents, yeast, baker's, active dry$/, "Yeast, baker's, active dry"],
  [/^Leavening agents, yeast, baker's, compressed$/, "Yeast, baker's, fresh"],
  [/^Apples, raw, with skin.*$/, 'Apple, raw, with skin'],
  [/^Apples, raw, without skin$/, 'Apple, raw, without skin'],
  [/^Apples, raw, (.*), with skin.*$/, 'Apple, $1, raw'],
  [/^Bananas, raw$/, 'Banana, raw'],
  [/^Oranges, raw, all commercial varieties$/, 'Orange, raw'],
  [/^Oranges, raw, with peel$/, null],
  [/^Avocados, raw, all commercial varieties$/, 'Avocado, raw'],
  [/^Grapes, red or green.*raw$/, 'Grapes, red or green, raw'],
  [/^Grapes, american type.*raw$/, 'Grapes, Concord (slip skin), raw'],
  [/^Tangerines, \(mandarin oranges\), raw$/, 'Tangerine (mandarin orange), raw'],
  [/^Tangerines, \(mandarin oranges\), canned, juice pack$/, 'Mandarin oranges, canned in juice'],
  [/^Peaches, yellow, raw$/, 'Peach, raw'],
  [/^Pears, raw$/, 'Pear, raw'],
  [/^Plums, raw$/, 'Plum, raw'],
  [/^Plums, dried \(prunes\), uncooked$/, 'Prunes (dried plums)'],
  [/^Mangos, raw$/, 'Mango, raw'],
  [/^Lemons, raw, without peel$/, 'Lemon, raw'],
  [/^Limes, raw$/, 'Lime, raw'],
  [/^Kiwifruit, green, raw$/, 'Kiwi, green, raw'],
  [/^Kiwifruit, ZESPRI SunGold, raw$/, 'Kiwi, gold, raw'],
  [/^Melons, cantaloupe, raw$/, 'Cantaloupe, raw'],
  [/^Melons, honeydew, raw$/, 'Honeydew melon, raw'],
  [/^Melons, casaba, raw$/, 'Casaba melon, raw'],
  [/^Pineapple, raw, all varieties$/, 'Pineapple, raw'],
  [/^Grapefruit, raw, pink and red, all areas$/, 'Grapefruit, pink or red, raw'],
  [/^Grapefruit, raw, white, all areas$/, 'Grapefruit, white, raw'],
  [/^Cherries, sweet, raw$/, 'Cherries, sweet, raw'],
  [/^Raisins, seedless$/, 'Raisins'],
  [/^Raisins, dark, seedless.*$/, 'Raisins'],
  [/^Dates, medjool$/, 'Dates, medjool'],
  [/^Dates, deglet noor$/, 'Dates, deglet noor'],
  [/^Orange juice, raw.*$/, 'Orange juice, fresh'],
  [/^Orange juice, chilled, includes from concentrate$/, 'Orange juice'],
  [/^Apple juice, canned or bottled, unsweetened, without added ascorbic acid$/, 'Apple juice, unsweetened'],
  [/^Olives, ripe, canned \(small-extra large\)$/, 'Olives, black, canned'],
  [/^Olives, pickled, canned or bottled, green$/, 'Olives, green, pickled'],
  [/^Tomatoes, red, ripe, raw, year round average$/, 'Tomato, raw'],
  [/^Tomatoes, red, ripe, cooked$/, 'Tomatoes, cooked'],
  [/^Tomatoes, red, ripe, canned, packed in tomato juice$/, 'Tomatoes, canned'],
  [/^Tomatoes, red, ripe, canned, stewed$/, 'Tomatoes, canned, stewed'],
  [/^Tomatoes, grape, raw$/, 'Tomatoes, grape or cherry, raw'],
  [/^Tomato products, canned, (paste|puree|sauce), without salt added$/, 'Tomato $1, canned'],
  [/^Tomato products, canned, sauce$/, 'Tomato sauce, canned'],
  [/^Potatoes, flesh and skin, raw$/, 'Potato, raw, with skin'],
  [/^Potatoes, baked, flesh and skin, without salt$/, 'Potato, baked, with skin'],
  [/^Potatoes, baked, flesh, without salt$/, 'Potato, baked, without skin'],
  [/^Potatoes, boiled, cooked without skin, flesh, without salt$/, 'Potato, boiled, without skin'],
  [/^Potatoes, boiled, cooked in skin, flesh, without salt$/, 'Potato, boiled in skin'],
  [/^Potatoes, microwaved, cooked in skin, flesh and skin, without salt$/, 'Potato, microwaved, with skin'],
  [/^Potatoes, (russet|red|white|Russet), flesh and skin, (raw|baked).*$/, 'Potato, $1, $2, with skin'],
  [/^Potatoes, mashed, home-prepared, whole milk and (margarine|butter) added$/, 'Mashed potatoes, with whole milk and $1'],
  [/^Potatoes, mashed, dehydrated, prepared from flakes.*$/, 'Mashed potatoes, instant, prepared'],
  [/^Potatoes, hash brown, home-prepared$/, 'Hash browns, homemade'],
  [/^Potatoes, hash brown, frozen, plain, prepared.*$/, 'Hash browns, frozen, prepared'],
  [/^Potatoes, french fried, all types, salt added in processing, frozen, (home-prepared, )?oven-heated$/, 'French fries, frozen, oven-heated'],
  [/^Potatoes, french fried, all types, salt not added in processing, frozen, oven-heated$/, null],
  [/^Potatoes, french fried, steak fries.*$/, 'Steak fries, frozen, oven-heated'],
  [/^Potatoes, roasted, salt added.*$/, 'Potatoes, roasted'],
  [/^Potatoes, scalloped.*$/, 'Scalloped potatoes'],
  [/^Potatoes, au gratin.*$/, 'Potatoes au gratin'],
  [/^Potatoes, canned, drained solids$/, 'Potatoes, canned'],
  [/^Sweet potato, raw, unprepared.*$/, 'Sweet potato, raw'],
  [/^Sweet potato, cooked, baked in skin, flesh, without salt$/, 'Sweet potato, baked'],
  [/^Sweet potato, cooked, boiled, without skin$/, 'Sweet potato, boiled'],
  [/^Peppers, sweet, (green|red|yellow), raw$/, 'Bell pepper, $1, raw'],
  [/^Peppers, sweet, (green|red), cooked, boiled, drained, without salt$/, 'Bell pepper, $1, boiled'],
  [/^Peppers, sweet, (green|red), sauteed$/, 'Bell pepper, $1, sauteed'],
  [/^Peppers, sweet, red, canned.*$/, 'Bell pepper, red, canned'],
  [/^Peppers, jalapeno, (raw|canned).*$/, 'Jalapeno peppers, $1'],
  [/^Peppers, hot chili, (green|red), raw$/, 'Chili peppers, hot, $1, raw'],
  [/^Peppers, serrano, raw$/, 'Serrano peppers, raw'],
  [/^Squash, summer, zucchini, includes skin, raw$/, 'Zucchini, raw'],
  [/^Squash, summer, zucchini, includes skin, cooked, boiled, drained, without salt$/, 'Zucchini, boiled'],
  [/^Squash, summer, all varieties, (raw)$/, 'Summer squash, raw'],
  [/^Squash, summer, all varieties, cooked, boiled, drained, without salt$/, 'Summer squash, boiled'],
  [/^Squash, summer, crookneck and straightneck, raw$/, 'Yellow squash, raw'],
  [/^Squash, winter, (butternut|acorn|spaghetti|hubbard), raw$/, '$1 squash, raw'],
  [/^Squash, winter, (butternut|acorn|hubbard), (cooked, )?baked.*$/, '$1 squash, baked'],
  [/^Squash, winter, spaghetti, cooked.*$/, 'Spaghetti squash, cooked'],
  [/^Squash, winter, all varieties, cooked, baked, without salt$/, 'Winter squash, baked'],
  [/^Beans, snap, green, raw$/, 'Green beans, raw'],
  [/^Beans, snap, green, cooked, boiled, drained, without salt$/, 'Green beans, boiled'],
  [/^Beans, snap, green, canned, regular pack, drained solids$/, 'Green beans, canned'],
  [/^Beans, snap, green, frozen, cooked, boiled, drained without salt$/, 'Green beans, frozen, boiled'],
  [/^Beans, snap, yellow, raw$/, 'Wax beans (yellow snap beans), raw'],
  [/^Peas, green, raw$/, 'Green peas, raw'],
  [/^Peas, green, cooked, boiled, drained, without salt$/, 'Green peas, boiled'],
  [/^Peas, green \(.*\), canned, regular pack, drained solids$/, 'Green peas, canned'],
  [/^Peas, green, frozen, cooked, boiled, drained, without salt$/, 'Green peas, frozen, boiled'],
  [/^Peas, edible-podded, raw$/, 'Snow peas or sugar snap peas, raw'],
  [/^Peas, edible-podded, (cooked, )?boiled, drained, without salt$/, 'Snow peas or sugar snap peas, boiled'],
  [/^Corn, sweet, yellow, raw$/, 'Corn, sweet, raw'],
  [/^Corn, sweet, yellow, cooked, boiled, drained, without salt$/, 'Corn, sweet, boiled'],
  [/^Corn, sweet, yellow, canned, whole kernel, drained solids$/, 'Corn, sweet, canned'],
  [/^Corn, sweet, yellow, canned, cream style, regular pack$/, 'Corn, cream style, canned'],
  [/^Corn, sweet, yellow, frozen, kernels cut off cob, boiled, drained, without salt$/, 'Corn, sweet, frozen, boiled'],
  [/^Corn, sweet, yellow, frozen, kernels on cob, cooked, boiled, drained, without salt$/, 'Corn on the cob, frozen, boiled'],
  [/^Lettuce, iceberg.*raw$/, 'Iceberg lettuce'],
  [/^Lettuce, cos or romaine, raw$/, 'Romaine lettuce'],
  [/^Lettuce, green leaf, raw$/, 'Green leaf lettuce'],
  [/^Lettuce, butterhead.*raw$/, 'Butterhead lettuce, Boston or bibb'],
  [/^Lettuce, red leaf, raw$/, 'Red leaf lettuce'],
  [/^Onions, raw$/, 'Onion, raw'],
  [/^Onions, spring or scallions.*raw$/, 'Scallions (green onions), raw'],
  [/^Onions, sweet, raw$/, 'Onion, sweet, raw'],
  [/^Onions, yellow, sauteed$/, 'Onion, sauteed'],
  [/^Onions, cooked, boiled, drained, without salt$/, 'Onion, boiled'],
  [/^Cucumber, with peel, raw$/, 'Cucumber, raw'],
  [/^Carrots, baby, raw$/, 'Baby carrots, raw'],
  [/^Mushrooms, white, raw$/, 'White mushrooms, raw'],
  [/^Mushrooms, brown, italian, or crimini, raw$/, 'Cremini mushrooms, raw'],
  [/^Mushrooms, portabella, (raw|grilled)$/, 'Portabella mushrooms, $1'],
  [/^Mushrooms, canned, drained solids$/, 'Mushrooms, canned'],
  [/^Cabbage, chinese \(pak-choi\), raw$/, 'Bok choy, raw'],
  [/^Cabbage, chinese \(pak-choi\), cooked, boiled, drained, without salt$/, 'Bok choy, boiled'],
  [/^Cabbage, chinese \(pe-tsai\), raw$/, 'Napa cabbage, raw'],
  [/^Cabbage, chinese \(pe-tsai\), cooked, boiled, drained, without salt$/, 'Napa cabbage, boiled'],
  [/^Coriander \(cilantro\) leaves, raw$/, 'Cilantro (coriander leaves), raw'],
  [/^Catsup$/, 'Ketchup'],
  [/^Pickles, cucumber, dill or kosher dill$/, 'Pickles, dill'],
  [/^Pickles, cucumber, sweet.*$/, 'Pickles, sweet'],
  [/^Pickles, cucumber, sour$/, 'Pickles, sour'],
  [/^Vegetables, mixed, frozen, cooked, boiled, drained, without salt$/, 'Mixed vegetables, frozen, boiled'],
  [/^Vegetables, mixed, canned, drained solids$/, 'Mixed vegetables, canned'],
  [/^Yambean \(jicama\), raw$/, 'Jicama, raw'],
  [/^Artichokes, \(globe or french\), (raw)$/, 'Artichoke, raw'],
  [/^Artichokes, \(globe or french\), cooked, boiled, drained, without salt$/, 'Artichoke, boiled'],
  [/^Leeks, \(bulb and lower leaf-portion\), raw$/, 'Leeks, raw'],
  [/^Leeks, \(bulb and lower leaf-portion\), cooked, boiled, drained, without salt$/, 'Leeks, boiled'],
  [/^Nuts, almonds$/, 'Almonds'],
  [/^Nuts, walnuts, english$/, 'Walnuts'],
  [/^Nuts, pecans$/, 'Pecans'],
  [/^Nuts, cashew nuts, raw$/, 'Cashews, raw'],
  [/^Nuts, cashew nuts, dry roasted, with(out)? salt added$/, 'Cashews, dry roasted'],
  [/^Nuts, pistachio nuts, dry roasted, with(out)? salt added$/, 'Pistachios, dry roasted'],
  [/^Nuts, hazelnuts or filberts$/, 'Hazelnuts'],
  [/^Nuts, brazilnuts, dried, unblanched$/, 'Brazil nuts'],
  [/^Nuts, macadamia nuts, dry roasted, with(out)? salt added$/, 'Macadamia nuts, dry roasted'],
  [/^Nuts, pine nuts, dried$/, 'Pine nuts'],
  [/^Nuts, coconut meat, raw$/, 'Coconut meat, raw'],
  [/^Nuts, coconut meat, dried \(desiccated\), (not sweetened|sweetened, shredded|sweetened, flaked, packaged)$/, 'Coconut, dried, $1'],
  [/^Nuts, coconut milk, (raw|canned).*$/, 'Coconut milk, $1'],
  [/^Nuts, coconut water.*$/, 'Coconut water'],
  [/^Nuts, coconut cream, (raw|canned).*$/, 'Coconut cream, $1'],
  [/^Nuts, almond butter, plain, without salt added$/, 'Almond butter'],
  [/^Nuts, cashew butter, plain, without salt added$/, 'Cashew butter'],
  [/^Nuts, mixed nuts, (dry|oil) roasted, with peanuts, with salt added$/, 'Mixed nuts, $1 roasted, with peanuts, salted'],
  [/^Seeds, sunflower seed kernels, dried$/, 'Sunflower seeds, kernels, dried'],
  [/^Seeds, sunflower seed kernels, dry roasted, with salt added$/, 'Sunflower seeds, kernels, dry roasted, salted'],
  [/^Seeds, sunflower seed kernels, dry roasted, without salt$/, 'Sunflower seeds, kernels, dry roasted'],
  [/^Seeds, pumpkin and squash seed kernels, dried$/, 'Pumpkin seeds (pepitas), dried'],
  [/^Seeds, pumpkin and squash seed kernels, roasted, with(out)? salt added$/, 'Pumpkin seeds (pepitas), roasted'],
  [/^Seeds, pumpkin and squash seeds, whole, roasted, with salt added$/, 'Pumpkin seeds, whole, roasted, salted'],
  [/^Seeds, chia seeds, dried$/, 'Chia seeds'],
  [/^Seeds, flaxseed$/, 'Flaxseed'],
  [/^Seeds, hemp seed, hulled$/, 'Hemp seeds, hulled'],
  [/^Seeds, sesame seeds, whole, dried$/, 'Sesame seeds'],
  [/^Seeds, sesame butter, tahini.*$/, 'Tahini (sesame butter)'],
  [/^Peanuts, all types, raw$/, 'Peanuts, raw'],
  [/^Peanuts, all types, dry-roasted, with salt$/, 'Peanuts, dry-roasted, salted'],
  [/^Peanuts, all types, dry-roasted, without salt$/, 'Peanuts, dry-roasted'],
  [/^Peanuts, all types, oil-roasted, with salt$/, 'Peanuts, oil-roasted, salted'],
  [/^Peanuts, all types, cooked, boiled, with salt$/, 'Peanuts, boiled'],
  [/^Peanut butter, smooth style, with salt.*$/, 'Peanut butter, smooth'],
  [/^Peanut butter, chunk style, with salt$/, 'Peanut butter, chunky'],
  [/^Peanut butter, (smooth|chunk) style, without salt$/, false],
  [/^Peanut Butter, smooth.*$/, false],
  [/^Chickpeas \(garbanzo beans, bengal gram\), mature seeds, cooked, boiled, without salt$/, 'Chickpeas (garbanzo beans), boiled'],
  [/^Chickpeas \(garbanzo beans, bengal gram\), mature seeds, raw$/, 'Chickpeas (garbanzo beans), dry'],
  [/^Chickpeas \(garbanzo beans, bengal gram\), mature seeds, canned, drained solids$/, 'Chickpeas (garbanzo beans), canned, drained'],
  [/^Chickpeas \(garbanzo beans, bengal gram\), mature seeds, canned, solids and liquids$/, null],
  [/^Chickpeas \(garbanzo beans, bengal gram\), mature seeds, canned, drained, rinsed in tap water$/, null],
  [/^Lentils, mature seeds, cooked, boiled, without salt$/, 'Lentils, boiled'],
  [/^Lentils, raw$/, 'Lentils, dry'],
  [/^Lentils, pink or red, raw$/, 'Lentils, red, dry'],
  [/^Beans, (black|pinto|navy|white|great northern|black turtle|pink|small white), mature seeds, cooked, boiled, without salt$/, '$1 beans, boiled'],
  [/^Beans, (black|pinto|navy|white), mature seeds, raw$/, '$1 beans, dry'],
  [/^Beans, kidney, red, mature seeds, cooked, boiled, without salt$/, 'Kidney beans, red, boiled'],
  [/^Beans, kidney, all types, mature seeds, cooked, boiled, without salt$/, null],
  [/^Beans, kidney, red, mature seeds, raw$/, 'Kidney beans, red, dry'],
  [/^Beans, kidney, red, mature seeds, canned, drained solids$/, 'Kidney beans, red, canned, drained'],
  [/^Beans, pinto, mature seeds, canned, drained solids$/, 'Pinto beans, canned, drained'],
  [/^Beans, (black|navy|white|great northern|black turtle), mature seeds, canned.*$/, '$1 beans, canned'],
  [/^Beans, cranberry \(roman\), mature seeds, cooked, boiled, without salt$/, 'Cranberry (roman) beans, boiled'],
  [/^Beans, adzuki, mature seeds?, cooked, boiled, without salt$/, 'Adzuki beans, boiled'],
  [/^Beans, baked, canned, plain or vegetarian$/, 'Baked beans, canned'],
  [/^Beans, baked, canned, with (.*)$/, 'Baked beans, canned, with $1'],
  [/^Beans, baked, home prepared$/, 'Baked beans, homemade'],
  [/^Peas, (green, )?split, mature seeds, cooked, boiled, without salt$/, 'Split peas, boiled'],
  [/^Peas, (green, )?split, mature seeds, raw$/, 'Split peas, dry'],
  [/^Soybeans, mature seeds, raw$/, 'Soybeans, dry'],
  [/^Soybeans, mature (seeds, )?cooked, boiled, without salt$/, 'Soybeans, boiled'],
  [/^Soybeans, green, cooked, boiled, drained, without salt$/, 'Soybeans, green (edamame), boiled'],
  [/^Soybeans, green, raw$/, 'Soybeans, green (edamame), raw'],
  [/^Edamame, frozen, prepared$/, 'Edamame, shelled, cooked'],
  [/^Mung beans, mature seeds, cooked, boiled, without salt$/, 'Mung beans, boiled'],
  [/^Mung beans, mature seeds, raw$/, 'Mung beans, dry'],
  [/^Mung beans, mature seeds, sprouted, raw$/, 'Bean sprouts (mung), raw'],
  [/^Mung beans, mature seeds, sprouted, cooked, stir-fried$/, 'Bean sprouts (mung), stir-fried'],
  [/^Lima beans, large, mature seeds, cooked, boiled, without salt$/, 'Lima beans, boiled'],
  [/^Lima beans, large, mature seeds, canned$/, 'Lima beans, canned'],
  [/^Lima beans, thin seeded \(baby\), mature seeds, cooked, boiled, without salt$/, 'Baby lima beans, boiled'],
  [/^Cowpeas, common \(blackeyes, crowder, southern\), mature seeds, cooked, boiled, without salt$/, 'Black-eyed peas, boiled'],
  [/^Cowpeas, common \(blackeyes, crowder, southern\), mature seeds, canned, plain$/, 'Black-eyed peas, canned'],
  [/^Tofu, raw, firm, prepared with calcium sulfate$/, 'Tofu, firm'],
  [/^Tofu, raw, regular, prepared with calcium sulfate$/, 'Tofu, regular'],
  [/^Tofu, firm, prepared with calcium sulfate and magnesium chloride \(nigari\)$/, false],
  [/^Tofu, soft, prepared with calcium sulfate and magnesium chloride \(nigari\)$/, 'Tofu, soft'],
  [/^Tofu, extra firm, prepared with nigari$/, 'Tofu, extra firm'],
  [/^Tofu, hard, prepared with nigari$/, 'Tofu, hard'],
  [/^Soymilk, original and vanilla, unfortified$/, 'Soy milk, original'],
  [/^Soymilk, original and vanilla, with added calcium, vitamins A and D$/, null],
  [/^Soymilk \(all flavors\), unsweetened, with added calcium, vitamins A and D$/, 'Soy milk, unsweetened'],
  [/^Soymilk, chocolate, unfortified$/, 'Soy milk, chocolate'],
  [/^Soy sauce made from soy and wheat \(shoyu\)$/, 'Soy sauce'],
  [/^Soy sauce made from soy \(tamari\)$/, 'Tamari soy sauce'],
  [/^Soy sauce made from soy and wheat \(shoyu\), low sodium$/, 'Soy sauce, low sodium'],
  [/^Hummus, commercial$/, 'Hummus'],
  [/^Hummus, home prepared$/, 'Hummus, homemade'],
  [/^Veggie burgers or soyburgers, unprepared$/, 'Veggie burger'],
  [/^Beverages, coffee, brewed, prepared with tap water$/, 'Coffee, brewed'],
  [/^Beverages, coffee, brewed, espresso, restaurant-prepared$/, 'Espresso'],
  [/^Beverages, coffee, instant, regular, prepared with water$/, 'Coffee, instant, prepared'],
  [/^Beverages, coffee, ready to drink, milk based, sweetened$/, 'Coffee drink, milk based, sweetened, bottled'],
  [/^Beverages, tea, black, brewed, prepared with tap water$/, 'Tea, black, brewed'],
  [/^Beverages, tea, green, brewed, regular$/, 'Tea, green, brewed'],
  [/^Beverages, tea, herb, brewed, chamomile$/, 'Tea, chamomile, brewed'],
  [/^Beverages, tea, black, ready to drink$/, 'Iced tea, black, unsweetened, bottled'],
  [/^Beverages, carbonated, cola, regular$/, 'Cola'],
  [/^Beverages, carbonated, cola, without caffeine$/, 'Cola, caffeine free'],
  [/^Beverages, carbonated, club soda$/, 'Club soda'],
  [/^Beverages, carbonated, ginger ale$/, 'Ginger ale'],
  [/^Beverages, carbonated, grape soda$/, 'Grape soda'],
  [/^Beverages, carbonated, lemon-lime soda, no caffeine$/, 'Lemon-lime soda'],
  [/^Beverages, carbonated, orange$/, 'Orange soda'],
  [/^Beverages, carbonated, pepper-type, contains caffeine$/, 'Pepper-type soda (Dr Pepper type)'],
  [/^Beverages, carbonated, tonic water$/, 'Tonic water'],
  [/^Beverages, carbonated, root beer$/, 'Root beer'],
  [/^Beverages, carbonated, cream soda$/, 'Cream soda'],
  [/^Beverages, carbonated, limeade, high caffeine$/, null],
  [/^Beverages, water, tap, drinking$/, 'Water, tap'],
  [/^Beverages, water, bottled, generic$/, 'Water, bottled'],
  [/^Water, bottled, generic$/, 'Water, bottled'],
  [/^Beverages, almond milk, unsweetened, shelf stable$/, 'Almond milk, unsweetened'],
  [/^Beverages, almond milk, sweetened, vanilla flavor, ready-to-drink$/, 'Almond milk, sweetened, vanilla'],
  [/^Alcoholic beverage, beer, regular, all$/, 'Beer, regular'],
  [/^Alcoholic beverage, beer, light$/, 'Beer, light'],
  [/^Alcoholic beverage, wine, table, red$/, 'Wine, red'],
  [/^Alcoholic beverage, wine, table, white$/, 'Wine, white'],
  [/^Alcoholic beverage, wine, table, all$/, 'Wine, table, all types'],
  [/^Alcoholic beverage, wine, rose$/, 'Wine, rosé'],
  [/^Alcoholic beverage, wine, dessert, (sweet|dry)$/, 'Wine, dessert, $1'],
  [/^Alcoholic beverage, wine, light$/, 'Wine, light'],
  [/^Alcoholic [Bb]everage, wine, table, (red|white), (.*)$/, 'Wine, $1, $2'],
  [/^Alcoholic beverage, distilled, all \(gin, rum, vodka, whiskey\) (\d+) proof$/, 'Spirits (gin, rum, vodka, whiskey), $1 proof'],
  [/^Alcoholic beverage, distilled, (gin|rum|vodka|whiskey), (\d+) proof$/, '$1, $2 proof'],
  [/^Alcoholic beverage, liqueur, coffee with cream, 34 proof$/, 'Cream liqueur (Irish cream type), 34 proof'],
  [/^Fish, tuna, light, canned in water, drained solids.*$/, 'Tuna, light, canned in water'],
  [/^Fish, tuna, light, canned in oil, drained solids$/, 'Tuna, light, canned in oil'],
  [/^Fish, tuna, white, canned in (water|oil), drained solids$/, 'Tuna, white (albacore), canned in $1'],
  [/^Fish, tuna, fresh, yellowfin, raw$/, 'Tuna, yellowfin, raw'],
  [/^Fish, tuna, yellowfin, fresh, cooked, dry heat$/, 'Tuna, yellowfin, cooked'],
  [/^Fish, tuna salad$/, 'Tuna salad'],
  [/^Fish, salmon, Atlantic, farmed, (raw)$/, 'Salmon, Atlantic, farmed, raw'],
  [/^Fish, salmon, Atlantic, farmed, cooked, dry heat$/, 'Salmon, Atlantic, farmed, cooked'],
  [/^Fish, salmon, sockeye, cooked, dry heat$/, 'Salmon, sockeye, cooked'],
  [/^Fish, salmon, pink, canned, (.*)$/, 'Salmon, pink, canned'],
  [/^Fish, salmon, chinook, smoked.*$/, 'Salmon, smoked (lox)'],
  [/^Crustaceans, shrimp, mixed species, cooked, moist heat.*$/, 'Shrimp, cooked'],
  [/^Crustaceans, shrimp, mixed species, raw.*$/, 'Shrimp, raw'],
  [/^Crustaceans, shrimp, mixed species, cooked, breaded and fried$/, 'Shrimp, breaded and fried'],
  [/^Crustaceans, shrimp, mixed species, canned.*$/, 'Shrimp, canned'],
  [/^Crustaceans, crab, alaska king, imitation, made from surimi$/, 'Imitation crab (surimi)'],
  [/^Fish, fish sticks, frozen, prepared$/, 'Fish sticks, frozen, prepared'],
  [/^Fast foods, potato, french fried in vegetable oil$/, 'French fries (fast food)'],
  [/^Fast foods, potato, mashed$/, 'Mashed potatoes (fast food)'],
  [/^Fast foods, potatoes, hash browns, round pieces or patty$/, 'Hash browns (fast food)'],
  [/^Fast foods, pizza chain, 14" pizza, (cheese|pepperoni|sausage|meat and vegetable) topping, (regular|thick|thin) crust$/, 'Pizza, $1, $2 crust (fast food)'],
  [/^Pizza, (cheese|pepperoni|meat and vegetable) topping, (regular|rising|thin|thick) crust, frozen, cooked$/, 'Pizza, $1, $2 crust, frozen, cooked'],
  [/^Fast foods, (.*)$/i, null],
  [/^Sugars, granulated$/, 'White sugar, granulated'],
  [/^Sugars, brown$/, 'Brown sugar'],
  [/^Sugars, powdered$/, 'Powdered sugar'],
  [/^Sugars, maple$/, 'Maple sugar'],
  [/^Syrups, maple$/, 'Maple syrup'],
  [/^Syrups, table blends, pancake$/, 'Pancake syrup'],
  [/^Syrups, corn, (light|dark|high-fructose)$/, 'Corn syrup, $1'],
  [/^Syrups, chocolate, fudge-type$/, 'Chocolate syrup, fudge-type'],
  [/^Sweetener, syrup, agave$/, 'Agave syrup'],
  [/^Candies, milk chocolate$/, 'Milk chocolate'],
  [/^Candies, milk chocolate, with almonds$/, 'Milk chocolate with almonds'],
  [/^Candies, semisweet chocolate$/, 'Chocolate chips, semisweet'],
  [/^Candies, white chocolate$/, 'White chocolate'],
  [/^Chocolate, dark, (\d\d)- ?(\d\d)% cacao solids$/, 'Dark chocolate, $1-$2% cacao'],
  [/^Candies, chocolate, dark, NFS \((\d\d)-(\d\d)% cacao solids\)$/, 'Dark chocolate, $1-$2% cacao'],
  [/^Candies, hard$/, 'Hard candy'],
  [/^Candies, marshmallows$/, 'Marshmallows'],
  [/^Candies, jellybeans$/, 'Jelly beans'],
  [/^Candies, gumdrops.*$/, 'Gumdrops and gummy candies'],
  [/^Candies, caramels$/, 'Caramels'],
  [/^Ice creams, (vanilla|chocolate|strawberry)$/, 'Ice cream, $1'],
  [/^Ice creams, vanilla, rich$/, 'Ice cream, vanilla, rich (premium)'],
  [/^Ice creams, chocolate, rich$/, 'Ice cream, chocolate, rich (premium)'],
  [/^Ice creams, (vanilla|chocolate), light$/, 'Ice cream, $1, light'],
  [/^Ice creams, french vanilla, soft-serve$/, 'Ice cream, soft-serve, french vanilla'],
  [/^Ice creams, vanilla, light, soft-serve$/, 'Ice cream, soft-serve, vanilla, light'],
  [/^Jams and preserves$/, 'Jam or preserves'],
  [/^Jellies$/, 'Jelly'],
  [/^Chocolate-flavored hazelnut spread$/, 'Chocolate hazelnut spread (Nutella type)'],
  [/^Cocoa, dry powder, unsweetened$/, 'Cocoa powder, unsweetened'],
  [/^Snacks, potato chips, plain, salted$/, 'Potato chips, plain'],
  [/^Snacks, potato chips, (barbecue|sour-cream-and-onion|cheese)-flavor$/, 'Potato chips, $1 flavor'],
  [/^Snacks?, potato chips, made from dried potatoes, plain$/, 'Potato crisps, stacked (Pringles type)'],
  [/^Snacks, tortilla chips, plain, white corn, salted$/, 'Tortilla chips, plain'],
  [/^Snacks, tortilla chips, nacho(-flavor| cheese)$/, 'Tortilla chips, nacho cheese'],
  [/^Snacks, popcorn, air-popped$/, 'Popcorn, air-popped'],
  [/^Snacks, popcorn, oil-popped, microwave, regular flavor.*$/, 'Popcorn, microwave, butter flavor'],
  [/^Snacks, popcorn, oil-popped, white popcorn, salt added$/, 'Popcorn, oil-popped'],
  [/^Snacks, pretzels, hard, plain, salted$/, 'Pretzels, hard, salted'],
  [/^Snacks, pretzels, soft$/, 'Pretzel, soft'],
  [/^Snacks, rice cakes, brown rice, plain$/, 'Rice cakes, brown rice, plain'],
  [/^Snacks, beef jerky, chopped and formed$/, 'Beef jerky'],
  [/^Snacks, corn-based, extruded, chips, plain$/, 'Corn chips, plain'],
  [/^Snacks, corn-based, extruded, chips, barbecue-flavor$/, 'Corn chips, barbecue flavor'],
  [/^Snacks, corn-based, extruded, puffs or twists, cheese-flavor$/, 'Cheese puffs (corn snack)'],
  [/^Snacks, granola bars, hard, plain$/, 'Granola bar, hard, plain'],
  [/^Snacks, granola bars, soft, uncoated, (.*)$/, 'Granola bar, soft, $1'],
  [/^Snacks, granola bars, soft, coated, milk chocolate coating, (.*)$/, 'Granola bar, soft, chocolate coated, $1'],
  [/^Snacks, granola bars, (hard|soft), (.*)$/, 'Granola bar, $1, $2'],
  [/^Snacks, rice cakes, brown rice, (.*)$/, 'Rice cakes, brown rice, $1'],
  [/^Snacks, tortilla chips, (ranch|taco)-flavor$/, 'Tortilla chips, $1 flavor'],
  [/^Snacks, tortilla chips, yellow, plain, salted$/, false],
  [/^Snacks, popcorn, (caramel-coated.*|cheese-flavor)$/, 'Popcorn, $1'],
  [/^Snacks, pretzels, hard, (.*)$/, 'Pretzels, hard, $1'],
  [/^Snacks, trail mix, regular$/, 'Trail mix'],
  [/^Snacks, trail mix, regular, with chocolate chips, salted nuts and seeds$/, 'Trail mix with chocolate chips'],
  [/^Snacks, trail mix, tropical$/, 'Trail mix, tropical'],
  [/^Salad dressing, mayonnaise, regular$/, 'Mayonnaise'],
  [/^Salad dressing, mayonnaise, light$/, 'Mayonnaise, light'],
  [/^Salad dressing, ranch dressing, regular$/, 'Ranch dressing'],
  [/^Salad dressing, (\w+) dressing, commercial, regular$/, '$1 dressing'],
  [/^Salad dressing, (thousand island|caesar|blue or roquefort cheese)( dressing)?, (commercial, )?regular$/, '$1 dressing'],
  [/^Salad dressing, home recipe, vinegar and oil$/, 'Vinegar and oil dressing, homemade'],
  [/^Margarine, regular, 80% fat, composite, stick, with salt$/, 'Margarine, stick'],
  [/^Margarine, regular, 80% fat, composite, tub, with salt$/, 'Margarine, tub'],
  [/^Oil, olive, salad or cooking$/, 'Olive oil'],
  [/^Oil, vegetable, soybean, refined$/, 'Vegetable oil (soybean)'],
  [/^Oil, soybean, salad or cooking$/, null],
  [/^Oil, corn, industrial and retail, all purpose salad or cooking$/, 'Corn oil'],
  [/^Oil, sunflower, linoleic, \(approx. 65%\)$/, 'Sunflower oil'],
  [/^Oil, safflower, salad or cooking, high oleic.*$/, 'Safflower oil'],
  [/^Oil, peanut, salad or cooking$/, 'Peanut oil'],
  [/^Oil, sesame, salad or cooking$/, 'Sesame oil'],
  [/^Fat, beef tallow$/, 'Beef tallow'],
  [/^Fat, duck$/, 'Duck fat'],
  [/^Spices, pepper, black$/, 'Black pepper'],
  [/^Spices, pepper, (red or cayenne|white)$/, '$1 pepper'],
  [/^Spices, (\w+) powder$/, '$1 powder'],
  [/^Spices, (\w+), (ground|dried)$/, '$1, $2'],
  [/^Salt, table$/, 'Salt, table'],
  [/^Sauce, pasta, spaghetti\/marinara, ready-to-serve$/, 'Pasta sauce, marinara'],
  [/^Sauce, salsa, ready-to-serve$/, 'Salsa'],
  [/^Sauce, barbecue$/, 'Barbecue sauce'],
  [/^Sauce, ready-to-serve, pepper or hot$/, 'Hot sauce'],
  [/^Sauce, hot chile, sriracha$/, 'Sriracha hot chili sauce'],
  [/^Sauce, teriyaki, ready-to-serve$/, 'Teriyaki sauce'],
  [/^Soup, chicken broth, ready-to-serve$/, 'Chicken broth'],
  [/^Soup, beef broth or bouillon canned, ready-to-serve$/, 'Beef broth'],
  [/^Soup, stock, (chicken|beef), home-prepared$/, '$1 stock, homemade'],
  [/^Soup, ramen noodle, any flavor, dry$/, 'Ramen noodles, instant, dry'],
  [/^Soup, (.*), canned, prepared with equal volume water$/, '$1 soup, canned, prepared'],
  [/^Soup, (.*), canned, condensed$/, '$1 soup, canned, condensed'],
  [/^Frankfurter, (beef|turkey|chicken|pork|meat|beef and pork)$/, 'Hot dog (frankfurter), $1'],
  [/^Luncheon meat, pork and chicken, minced, canned, includes SPAM$/, 'Luncheon meat, canned (Spam type)'],
  [/^Luncheon meat, pork, ham, and chicken, minced, canned.*$/, 'Luncheon meat, canned, reduced sodium (Spam Lite type)'],
  [/^Pork sausage, link\/patty, cooked, pan-fried$/, 'Pork sausage, link or patty, pan-fried'],
  [/^Pork sausage, link\/patty, unprepared$/, 'Pork sausage, link or patty, raw'],
  [/^Pork sausage, link\/patty, fully cooked, microwaved$/, null],
  [/^Sausage, Italian, pork, (raw|cooked)$/, 'Italian sausage, pork, $1'],
  [/^Ham, sliced, regular \(approximately 11% fat\)$/, 'Ham, sliced, deli'],
  [/^Ham, sliced, pre-packaged, deli meat \(96%fat free, water added\)$/, 'Ham, sliced, deli, 96% fat free'],
  [/^Turkey breast, sliced, prepackaged$/, 'Turkey breast, sliced, deli'],
  [/^Beef, cured, pastrami$/, 'Pastrami, beef'],
  [/^Beef, cured, corned beef, brisket, cooked$/, 'Corned beef brisket, cooked'],
  [/^Beef, cured, corned beef, canned$/, 'Corned beef, canned'],
  [/^Bacon, turkey, microwaved$/, 'Turkey bacon, microwaved'],
  [/^Wheat flour, white, all-purpose, enriched, bleached$/, 'Flour, all-purpose, white'],
  [/^Wheat flour, white, all-purpose, unenriched$/, null],
  [/^Wheat flour, whole-grain.*$/, 'Flour, whole wheat'],
  [/^Wheat flour, white, bread, enriched$/, 'Flour, bread'],
  [/^Wheat flour, white, cake, enriched$/, 'Flour, cake'],
  [/^Wheat flour, white, all-purpose, self-rising, enriched$/, 'Flour, self-rising'],
  [/^Quinoa, cooked$/, 'Quinoa, cooked'],
  [/^Quinoa, uncooked$/, 'Quinoa, dry'],
  [/^Couscous, cooked$/, 'Couscous, cooked'],
  [/^Barley, pearled, (cooked|raw)$/, 'Barley, pearled, $1'],
  [/^Cornstarch$/, 'Cornstarch'],
  [/^Restaurant, (Chinese|Mexican|Italian|Latino|family style), (.*)$/, null],
]

function nameFor(food) {
  const desc = food.d
  for (const [re, to] of NAME_BY_DESC) {
    if (re.test(desc)) {
      if (to === false) return null
      if (to === null) break
      return cap(desc.replace(re, to))
    }
  }

  // Restaurant dishes: "Restaurant, Chinese, lemon chicken" -> "Lemon chicken (Chinese restaurant)"
  const rest = /^Restaurant, (Chinese|Mexican|Italian|Latino|family style), (.*)$/.exec(desc)
  if (rest) {
    const style = rest[1] === 'family style' ? 'restaurant' : `${rest[1]} restaurant`
    return `${cap(splitTop(rest[2]).join(', '))} (${style})`
  }

  const firstComma = desc.indexOf(',')
  const rawHead = (firstComma < 0 ? desc : desc.slice(0, firstComma)).trim()
  let segs = cleanSegments(desc, rawHead)
  let head = segs[0] ?? desc
  let tail = segs.slice(1)

  if (DROP_HEADS.has(head.toLowerCase()) && tail.length) {
    const suffix = /^fast foods?$/i.test(head) ? ' (fast food)' : ''
    if (/^carbonated$/i.test(tail[0] ?? '') && tail.length > 1) tail = tail.slice(1)
    head = cap(tail[0])
    tail = tail.slice(1)
    // "Hamburger, single, regular patty, with condiments (fast food)"
    if (suffix) return joinName(head, tail) + suffix
  }

  const key = head.toLowerCase()
  const meat = /^(chicken|turkey|beef|pork|lamb|veal|duck|bison|deer|elk)$/.exec(key)
  if (meat) {
    if (/^ground$/i.test(tail[0] ?? '')) return joinName(`Ground ${key}`, tail.slice(1))
    let cut = []
    let i = 0
    while (i < tail.length && !STATE.test(tail[i])) cut.push(tail[i++])
    // "loin, tenderloin" -> "tenderloin"; "round, top round" -> "top round"
    cut = cut.filter((c, j) => !(j + 1 < cut.length && (cut[j + 1].toLowerCase().includes(c.toLowerCase()) || /^(loin|short loin|round|rib|chuck)$/i.test(c))))
    const cutText = cut.join(' ').replace(/\s*\((chops|roasts|steaks)\)/gi, ' $1').replace(/\s+/g, ' ').trim()
    const meatHead = /^(ham|bacon)\b/i.test(cutText) ? cap(cutText) : `${cap(key)}${cutText ? ' ' + lower1(cutText) : ''}`
    return joinName(meatHead, tail.slice(i))
  }

  if (HEAD_RENAME[key]) return joinName(HEAD_RENAME[key], tail)
  const suffix = COMPOSE[key]
  if (suffix && tail.length && !STATE.test(tail[0])) {
    const variety = tail[0]
    let composed = `${variety} ${suffix}`
    // "Fig bars" and "Saltines" already name the food; "X with Y" takes the noun before "with".
    if (variety.toLowerCase().includes(suffix.toLowerCase()) || ALREADY_NOUN.test(variety)) composed = variety
    else if (/ with /.test(variety)) composed = variety.replace(/ with /, ` ${suffix} with `)
    return joinName(cap(composed), tail.slice(1))
  }
  return joinName(head, tail)
}

// ------------------------------------------------------------------ popularity

/** Names (after renaming) that people log all the time; the number is the popularity weight. */
const POPULAR = [
  [/^Egg, whole, raw$/, 99], [/^Egg, (hard-boiled|scrambled|fried)$/, 97], [/^Egg, (poached|omelet)$/, 90], [/^Egg white, raw$/, 92], [/^Egg yolk, raw$/, 80],
  [/^Whole milk$/, 99], [/^Reduced fat milk, 2%$/, 97], [/^(Lowfat milk, 1%|Skim milk, nonfat)$/, 95], [/^Chocolate milk/, 75], [/^Buttermilk, lowfat$/, 70],
  [/^Greek yogurt, plain, nonfat$/, 97], [/^Greek yogurt, plain, (lowfat|whole milk)$/, 95], [/^Greek yogurt/, 85], [/^Yogurt, plain, (whole milk|low fat|skim milk)$/, 92],
  [/^Butter, salted$/, 99], [/^Butter, unsalted$/, 96], [/^Ghee/, 75],
  [/^Cheddar cheese$/, 98], [/^Mozzarella cheese/, 92], [/^(Parmesan cheese, grated|Swiss cheese|Feta cheese|Cream cheese|American cheese|Provolone cheese|Monterey Jack cheese|Gouda cheese|Blue cheese|Brie cheese|Colby cheese|Goat cheese, soft)$/, 90],
  [/^Cottage cheese, creamed \(4% fat\)$/, 94], [/^Cottage cheese, (lowfat|nonfat)/, 95], [/^Cottage cheese/, 70], [/^Ricotta cheese/, 80], [/^Sour cream$/, 85], [/^Heavy whipping cream$/, 88], [/^Half and half$/, 88],
  [/^Chicken breast, roasted$/, 99], [/^Chicken breast, skinless, boneless, (raw|grilled)$/, 98], [/^Chicken breast/, 90], [/^Chicken thigh, roasted$/, 95], [/^Chicken (thigh|drumstick|wing|leg)/, 85],
  [/^Chicken meat, roasted$/, 90], [/^Rotisserie chicken/, 88], [/^Ground chicken/, 85], [/^Ground turkey/, 88], [/^Turkey breast, roasted$/, 90], [/^Turkey meat, roasted$/, 85],
  [/^Ground beef, 85% lean, patty, broiled$/, 99], [/^Ground beef, (80|90|93)% lean, patty, broiled$/, 97], [/^Ground beef, \d+% lean, raw$/, 95], [/^Ground beef/, 90],
  [/^Beef (top sirloin steak|ribeye steak|rib eye steak|tenderloin steak|flank steak|brisket|chuck|top round|t-bone|porterhouse|top loin|short ribs|tri-tip|eye of round|bottom round|skirt)/, 85],
  [/^Bacon, pan-fried$/, 97], [/^Bacon/, 88], [/^Ham, cured/, 88], [/^Ham, sliced, deli$/, 90], [/^Pork (tenderloin|center loin chops|top loin chops|loin|spareribs|backribs|shoulder)/, 85], [/^Ground pork/, 88],
  [/^White rice, cooked$/, 99], [/^Brown rice, cooked$/, 98], [/^(White|Brown) rice, dry$/, 92], [/^(White|Brown|Sticky) rice, /, 80], [/^Wild rice, cooked$/, 75],
  [/^Pasta, cooked$/, 99], [/^Pasta, dry$/, 94], [/^Pasta, whole-wheat/, 88], [/^Egg noodles/, 78], [/^Quinoa, cooked$/, 92], [/^Quinoa, dry$/, 80], [/^Couscous, cooked$/, 85],
  [/^Oats, rolled, dry \(oatmeal\)$/, 99], [/^Oatmeal, cooked with water$/, 97], [/^Oatmeal, instant/, 85], [/^Granola, homemade$/, 85], [/^Cheerios cereal$/, 85],
  [/^White bread$/, 99], [/^Whole-wheat bread$/, 98], [/^(Wheat|Rye|Multi-grain|French or sourdough|Italian) bread$/, 92], [/^[\w -]+ bread, toasted$/, 78], [/^Pita bread/, 82], [/^Bagel, plain$/, 92],
  [/^English muffin, plain$/, 88], [/^Tortilla, (corn|flour)$/, 92], [/^Hamburger or hot dog bun, plain$/, 88], [/^Dinner roll, plain$/, 80], [/^Naan bread, plain$/, 80], [/^Croissant, butter$/, 85],
  [/^Banana, raw$/, 99], [/^Apple, raw, with skin$/, 99], [/^Orange, raw$/, 97], [/^Strawberries, raw$/, 97], [/^Blueberries, raw$/, 97], [/^Grapes, red or green, raw$/, 95], [/^Avocado, raw$/, 99],
  [/^(Raspberries|Blackberries|Watermelon|Pineapple|Mango|Peach|Pear|Plum|Kiwi, green|Cantaloupe|Lemon|Lime|Cherries, sweet|Grapefruit, pink or red|Pomegranates|Tangerine \(mandarin orange\)|Clementines|Nectarines|Apricots|Papayas|Honeydew melon|Cranberries|Figs), raw$/, 90],
  [/^(Raisins|Dates, medjool|Prunes \(dried plums\))$/, 85], [/^Orange juice$/, 97], [/^Orange juice, fresh$/, 92], [/^Apple juice, unsweetened$/, 90], [/^Applesauce/, 78],
  [/^(Broccoli|Spinach|Carrots|Tomato|Cucumber|Onion|Garlic|Kale|Cauliflower|Celery|Asparagus|Zucchini|Green beans|Sweet potato|Cabbage|Brussels sprouts|Eggplant|Beets|Arugula|Bell pepper, (red|green)|White mushrooms|Potato, raw, with skin|Corn, sweet|Green peas|Baby carrots|Scallions \(green onions\)|Ginger root|Radishes|Jalapeno peppers|Cilantro \(coriander leaves\)|Parsley, fresh|Basil, fresh|Butternut squash|Bok choy|Pumpkin|Leeks|Okra|Turnips|Parsnips|Fennel, bulb|Artichoke), raw$/, 93],
  [/^(Broccoli|Tomato|Spinach|Carrots), raw$/, 98], [/^Potato, baked, with skin$/, 98], [/^Potato, (boiled|baked)/, 93], [/^Sweet potato, baked$/, 97], [/^Mashed potatoes, with whole milk and butter$/, 90],
  [/^(Iceberg|Romaine|Green leaf) lettuce$/, 93], [/^(Broccoli|Spinach|Carrots|Cauliflower|Green beans|Green peas|Corn, sweet|Asparagus|Kale|Cabbage|Brussels sprouts|Zucchini|Onion), boiled$/, 85],
  [/^French fries/, 88], [/^Hash browns/, 80], [/^Tomato (sauce|paste), canned$/, 82], [/^Tomatoes, canned$/, 82], [/^Ketchup$/, 88], [/^Pickles, dill$/, 80], [/^Salsa$/, 85],
  [/^Almonds$/, 99], [/^(Walnuts|Pecans|Cashews, raw|Cashews, dry roasted|Pistachios, dry roasted|Peanuts, dry-roasted, salted|Peanuts, raw|Hazelnuts|Macadamia nuts, dry roasted|Brazil nuts|Pine nuts)$/, 92],
  [/^Almonds, dry roasted/, 88], [/^Peanut butter, smooth$/, 99], [/^Peanut butter, chunky$/, 95], [/^Almond butter$/, 90], [/^(Chia seeds|Flaxseed|Sunflower seeds, kernels, dried|Pumpkin seeds \(pepitas\), dried|Sesame seeds|Hemp seeds, hulled|Tahini \(sesame butter\))$/, 88],
  [/^Olive oil$/, 99], [/^(Canola|Coconut|Avocado|Vegetable|Sesame|Sunflower|Peanut|Corn) oil/, 90], [/^Mayonnaise$/, 92], [/^Ranch dressing$/, 88], [/^Margarine, (stick|tub)$/, 80],
  [/^Salmon, Atlantic, farmed, cooked$/, 99], [/^Salmon, Atlantic, farmed, raw$/, 97], [/^Salmon/, 88], [/^Tuna, light, canned in water$/, 99], [/^Tuna, white \(albacore\), canned in water$/, 95], [/^Tuna/, 88], [/^Tuna salad$/, 80],
  [/^Shrimp, cooked$/, 95], [/^Shrimp/, 85], [/^(Cod, Atlantic|Tilapia|Halibut, Atlantic and Pacific|Trout, rainbow, farmed|Catfish, channel, farmed|Haddock|Mahimahi|Sardine, Atlantic|Swordfish|Sea bass, mixed species|Snapper, mixed species|Pollock, Alaska|Mackerel, Atlantic|Crab, blue|Lobster, northern|Scallop|Clam|Mussel|Oyster)/, 80], [/^Tilapia, cooked$/, 92], [/^Cod, Atlantic, cooked$/, 92],
  [/^(Black|Pinto|Navy|White) beans, boiled$/, 95], [/^Kidney beans, red, boiled$/, 95], [/^Chickpeas \(garbanzo beans\), (boiled|canned, drained)$/, 96], [/^Lentils, boiled$/, 97], [/^(Black|Pinto|Navy|White) beans, canned/, 88], [/^Kidney beans, red, canned/, 88],
  [/^Tofu, (firm|extra firm|regular)$/, 92], [/^Hummus$/, 92], [/^Soy milk, (original|unsweetened)$/, 88], [/^Soy sauce$/, 85], [/^Refried beans, canned, traditional/, 82], [/^Baked beans, canned$/, 85], [/^Edamame/, 85], [/^Tempeh$/, 82], [/^Split peas, boiled$/, 80], [/^Black-eyed peas, boiled$/, 80],
  [/^Coffee, brewed$/, 99], [/^Espresso$/, 90], [/^Tea, (black|green), brewed$/, 92], [/^Cola$/, 95], [/^(Ginger ale|Lemon-lime soda|Root beer|Club soda|Tonic water|Orange soda)$/, 80], [/^Water, (tap|bottled)$/, 85], [/^Almond milk, unsweetened$/, 92],
  [/^Beer, regular$/, 99], [/^Beer, light$/, 95], [/^Wine, (red|white)$/, 97], [/^Wine, (rosé|table, all types)$/, 85], [/^(Vodka|Whiskey|Gin|Rum), \d+ proof$/, 88], [/^Spirits/, 85], [/^Red Bull energy drink$/, 80], [/^Gatorade sports drink$/, 82],
  [/^White sugar, granulated$/, 95], [/^Brown sugar$/, 88], [/^Honey$/, 95], [/^Maple syrup$/, 90], [/^Jam or preserves$/, 85], [/^Milk chocolate$/, 92], [/^Dark chocolate, \d/, 90], [/^Ice cream, (vanilla|chocolate)$/, 93], [/^Chocolate hazelnut spread/, 85],
  [/^Chocolate chip cookies$/, 90], [/^Brownie$/, 82], [/^Doughnut, glazed$/, 85], [/^Cheesecake$/, 80], [/^(Saltine crackers|Graham crackers|Snack crackers \(Ritz type\))$/, 80], [/^(Blueberry muffin|Pancakes, plain|Waffle, plain)/, 82],
  [/^Potato chips, plain$/, 93], [/^Tortilla chips, plain$/, 90], [/^Popcorn, (air-popped|oil-popped|microwave)/, 88], [/^Pretzels, hard, salted$/, 85], [/^Granola bar/, 80], [/^Trail mix$/, 80], [/^Beef jerky$/, 85], [/^Rice cakes, brown rice, plain$/, 82],
  [/^Flour, all-purpose, white$/, 90], [/^Flour, whole wheat$/, 82], [/^Cornstarch$/, 70], [/^Salt, table$/, 85], [/^Black pepper$/, 80],
  [/^(Hamburger|Cheeseburger), single, regular patty, with condiments( and vegetables)? \(fast food\)$/, 90], [/^Pizza, (cheese|pepperoni), regular crust/, 90], [/^(Burrito|Taco|Chicken nuggets|Chicken tenders|Nachos|Quesadilla|Fish sandwich|Onion rings|Submarine sandwich)\b(?!-).*\(fast food\)$/, 78],
  [/^McDonald's (Big Mac|french fries|Chicken McNuggets|Egg McMuffin|cheeseburger)$/, 80], [/^Burger King Whopper$/, 78],
  [/^Hot dog \(frankfurter\), (beef|beef and pork)$/, 88], [/^Hot dog \(frankfurter\)/, 70], [/^(Pepperoni|Italian sausage, pork, cooked|Pork sausage, link or patty, pan-fried|Turkey breast, sliced, deli|Pastrami, beef|Turkey bacon, microwaved)/, 85], [/^(Beef|Turkey|Pork|Beef and pork) (bologna|salami)|^Salami/, 75],
  [/^(Chicken noodle|Tomato|Cream of mushroom|Minestrone|Vegetable beef) soup, canned, prepared$/, 82], [/^(Chicken|Beef) broth$/, 85], [/^Pasta sauce, marinara$/, 90], [/^(Barbecue sauce|Hot sauce|Teriyaki sauce|Sriracha hot chili sauce|Mustard, prepared, yellow|Alfredo sauce|Pesto sauce)/, 80],
  [/^(Macaroni and cheese|Lasagna|Chili con carne with beans|Spaghetti with meat sauce|Beef stew|Chicken pot pie|Egg rolls|Burrito)/, 75],
]

/** Wording that makes a food a less likely pick; subtracted from the base weight. */
const UNPOPULAR = [
  [/substitute|imitation|meatless|analog/i, 18], [/powder|dried|dehydrated|flour|meal\b|bran\b|germ\b/i, 8], [/canned/i, 6], [/frozen/i, 6],
  [/low ?fat|fat[- ]free|nonfat|reduced|light|lite|diet/i, 5], [/sweetened|syrup|candied/i, 4], [/raw/i, -4], [/with salt|salted/i, 2],
  [/lean only/i, 6], [/liver|tongue|heart|kidney|giblets|tripe/i, 12], [/unprepared|uncooked|dry\b/i, 5], [/mix\b/i, 6], [/condensed/i, 6],
  [/wild|farmed|mixed species/i, 1], [/shake|bar\b|sandwich|cone/i, 3],
]

const GROUP_BASE = {
  '0100': 45, '0200': 30, '0400': 35, '0500': 45, '0600': 35, '0700': 35, '0800': 38, '0900': 48, '1000': 40, '1100': 46,
  '1200': 42, '1300': 40, '1400': 38, '1500': 40, '1600': 42, '1700': 28, '1800': 40, '1900': 36, '2000': 42, '2100': 40,
  '2200': 36, '2500': 38, '3600': 34,
}

function popularity(food, name) {
  let penalty = Math.max(0, name.split(',').length - 2) * 3 + Math.max(0, Math.floor((name.length - 28) / 8))
  for (const [re, points] of UNPOPULAR) if (re.test(food.d)) penalty += points
  if (food.w.length === 0) penalty += 4
  for (const [re, weight] of POPULAR) {
    if (!re.test(name)) continue
    // A pattern anchored at the end names one food; an open one names a family, where plainer members rank higher.
    return re.source.endsWith('$') ? weight : Math.max(50, weight - Math.max(0, penalty))
  }
  return Math.max(1, Math.min(69, Math.round((GROUP_BASE[food.g] ?? 30) - penalty)))
}

/** Among foods that end up with the same name, which USDA record to keep (higher wins). */
function variantPreference(food) {
  let score = 0
  if (food.main) score += 3
  if (/with salt|salt added/i.test(food.d)) score -= 2
  if (/unenriched|without added vitamin/i.test(food.d)) score -= 2
  if (/all grades|all varieties|all types/i.test(food.d)) score += 2
  if (/separable lean and fat/i.test(food.d)) score += 1
  score += Math.min(3, food.w.length)
  score -= food.d.length / 200
  return score
}

// ------------------------------------------------------------------ portions

const FRACTIONS = [[0.5, '1/2'], [0.25, '1/4'], [0.75, '3/4'], [0.33, '1/3'], [0.333, '1/3'], [0.67, '2/3'], [0.667, '2/3'], [0.125, '1/8']]

function amountText(amount) {
  for (const [value, text] of FRACTIONS) if (Math.abs(amount - value) < 0.004) return text
  return String(Math.round(amount * 100) / 100)
}

function portionsFor(food) {
  const seen = new Set()
  const out = []
  const sorted = [...food.w].sort((a, b) => a.seq - b.seq)
  for (const w of sorted) {
    if (!(w.grams > 0) || !(w.amount > 0) || !Number.isFinite(w.grams)) continue
    // Whole birds, roasts, cakes and melons are not portions anyone logs, and make a poor default amount.
    if (w.grams > MAX_PORTION_GRAMS) continue
    let desc = w.desc.replace(/\s+/g, ' ').trim()
    if (!desc || /yield|refuse|with bone|bone removed\)|cooked \(|crumbled, not packed|NLEA serving \(/i.test(desc) && sorted.length > 2) continue
    desc = desc.replace(/^NLEA serving$/i, 'serving').replace(/\s*\(yield[^)]*\)/i, '')
    // "1 oz" style rows where the unit is a plain mass add nothing: the app converts mass units itself.
    if (/^(oz|lb|g|kg|gram|grams|ounce)$/i.test(desc)) continue
    const label = `${amountText(w.amount)} ${desc}`
    const key = label.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ label, grams: Math.round(w.grams * 10) / 10 })
  }
  // Put the portion a person most likely means first.
  const first = out.findIndex((p) => /^1 (medium|large(?= \(|$)|slice|fruit|egg|piece|bagel|muffin|tortilla|cookie|bar|patty|link|sandwich|item|can|bottle|container|fillet|breast|thigh|drumstick|wing|strip|frankfurter|doughnut|pancake|waffle)/i.test(p.label))
  if (first > 0) out.unshift(...out.splice(first, 1))
  return out.slice(0, MAX_PORTIONS)
}

// ------------------------------------------------------------------ build

const round = (value, digits) => {
  const f = 10 ** digits
  return Math.round(value * f) / f
}
const optional = (value, digits) => (value === undefined ? null : round(value, digits))
const normalizeName = (name) => name.toLowerCase().replace(/[^a-z0-9%]+/g, ' ').trim()

async function main() {
  const { foods, groups } = await loadFoods()
  const dropped = { group: 0, brand: 0, obscure: 0, 'no-energy': 0, 'no-macros': 0, 'energy-mismatch': 0, duplicate: 0, quota: 0 }
  const mismatched = []
  const byName = new Map()

  for (const food of foods) {
    const reason = selectable(food)
    if (reason) {
      dropped[reason]++
      continue
    }
    const problem = energyProblem(food.n)
    if (problem) {
      dropped[problem]++
      if (problem === 'energy-mismatch') mismatched.push(food.d)
      continue
    }
    const brandName = BRAND_KEEP[food.id] ?? BRAND_KEEP[Number(food.id)]
    const rawName = brandName ?? nameFor(food)
    if (rawName === null) {
      dropped.duplicate++
      continue
    }
    const name = rawName.replace(/\s+/g, ' ').replace(/ ,/g, ',').replace(/(?<=\w )(Breast|Drumstick|Thigh|Wing|Skin)\b/g, (w) => w.toLowerCase()).trim()
    const entry = { food, name, pop: brandName ? Math.max(60, popularity(food, name)) : popularity(food, name), pref: variantPreference(food) }
    const key = normalizeName(name)
    const existing = byName.get(key)
    if (!existing) byName.set(key, entry)
    else {
      dropped.duplicate++
      if (entry.pref > existing.pref) byName.set(key, entry)
    }
  }

  const why = argValue('--why')
  if (why) {
    const re = new RegExp(why, 'i')
    const final = new Map([...byName.values()].map((e) => [e.food.id, e]))
    for (const food of foods.filter((f) => re.test(f.d))) {
      const e = final.get(food.id)
      const fate = selectable(food) ?? energyProblem(food.n) ?? (e ? `kept as "${e.name}" pop ${e.pop}` : 'duplicate or dropped by rename')
      console.log(`${food.id} ${food.d} => ${fate}`)
    }
  }

  const kept = []
  const perGroup = {}
  for (const g of Object.keys(GROUP_QUOTA)) {
    const list = [...byName.values()].filter((e) => e.food.g === g).sort((a, b) => b.pop - a.pop || a.name.length - b.name.length)
    const take = list.slice(0, GROUP_QUOTA[g])
    dropped.quota += list.length - take.length
    perGroup[groups[g] ?? g] = take.length
    kept.push(...take)
  }
  kept.sort((a, b) => a.name.localeCompare(b.name, 'en'))

  const rows = kept.map(({ food, name, pop }) => {
    const n = food.n
    const portions = portionsFor(food)
    return [
      Number(food.id),
      name,
      food.d === name ? '' : food.d,
      pop,
      round(n.kcal, 0),
      round(n.p, 2),
      round(n.c, 2),
      round(n.f, 2),
      optional(n.fib, 1),
      optional(n.sug, 2),
      optional(n.sat, 2),
      optional(n.na, 0),
      n.alc ? round(n.alc, 1) : 0,
      portions.flatMap((p) => [p.label, p.grams]),
    ]
  })

  const json = JSON.stringify({ v: FORMAT_VERSION, foods: rows })
  const outDir = join(root, 'public', 'data')
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'foods.json'), json)

  const meta = {
    formatVersion: FORMAT_VERSION,
    approx: false,
    source: SOURCE.name,
    publisher: SOURCE.publisher,
    license: SOURCE.license,
    sourceUrl: SOURCE_URL,
    sourceRepo: `https://github.com/${SOURCE.repo}`,
    sourceCommit: SOURCE.commit,
    sourceFiles: SOURCE.files,
    citation: 'U.S. Department of Agriculture, Agricultural Research Service. FoodData Central, SR Legacy (2018). fdc.nal.usda.gov.',
    foods: rows.length,
    portions: rows.reduce((sum, r) => sum + r[13].length / 2, 0),
    foodsInSource: foods.length,
    bytes: Buffer.byteLength(json),
    gzipBytes: gzipSync(json, { level: 9 }).length,
    perGroup,
    dropped,
    energyRule: 'Skipped when |kcal - (4P + 4C + 9F + 7A)| is over 25% of kcal and over 40 kcal.',
    builtBy: 'scripts/build-foods.mjs',
  }
  writeFileSync(join(outDir, 'foods.meta.json'), JSON.stringify(meta, null, 2) + '\n')

  if (args.includes('--list')) for (const e of kept) console.log(`${String(e.pop).padStart(2)}  ${e.food.g}  ${e.name}  <-  ${e.food.d}`)
  if (args.includes('--mismatched')) for (const d of mismatched) console.log(`energy-mismatch  ${d}`)
  process.stderr.write(`${rows.length} foods, ${meta.portions} portions, ${meta.bytes} bytes raw, ${meta.gzipBytes} bytes gzip\n`)
  process.stderr.write(`dropped: ${JSON.stringify(dropped)}\n`)
}

main().catch((err) => {
  process.stderr.write(`${err.stack ?? err}\n`)
  process.exit(1)
})
