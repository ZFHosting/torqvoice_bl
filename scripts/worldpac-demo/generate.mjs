// Writes the fictional Worldpac demo catalog (docs/fork/WORLDPAC-DEMO.md). Run it again when vehicles are added.
//
//   docker exec -i -w /app/tools torqvoice node --input-type=module - < scripts/worldpac-demo/generate.mjs
//   node --env-file=.env scripts/worldpac-demo/generate.mjs     (a development checkout)
//
// The database session is read-only and reads vehicle columns alone. Nothing is sent anywhere. It prints counts,
// never a VIN. Same vehicle, same parts: a second run gives the same file.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const VALID_VIN = /^[A-HJ-NPR-Z0-9]{17}$/
const hash = (text) => createHash('sha256').update(text).digest()
const unit = (text) => hash(text).readUInt32BE(0) / 2 ** 32
const cents = (amount) => Math.round(amount * 100) / 100

const TIERS = [
  [/ferrari|lamborghini|mclaren|aston|bentley|rolls|bugatti/i, 3.2],
  [/maserati|porsche|lotus/i, 1.9],
  [/bmw|mercedes|audi|jaguar|land rover|^rover|lexus|infiniti|acura|cadillac|alfa|volvo|tesla/i, 1.35],
]
const EUROPEAN =
  /mini|bmw|audi|mercedes|volkswagen|porsche|jaguar|rover|alfa|maserati|ferrari|lamborghini|mclaren|aston|volvo|saab|fiat|bentley|rolls|lotus|smart/i

export function engineOf({ make = '', model = '', engineSize, fuelType, year }) {
  const text = engineSize || ''
  const cylinders = Number(/\b[LIVHWRF]-?(\d{1,2})\b/i.exec(text)?.[1]) || 4
  return {
    cylinders: cylinders >= 2 && cylinders <= 16 ? cylinders : 4,
    label: /\d\.\dL/i.exec(text)?.[0] ?? '',
    electric:
      /electric/i.test(fuelType || '') ||
      (/\belectric\b/i.test(text) && !/hybrid|gas/i.test(text)) ||
      /tesla|rivian|lucid|polestar/i.test(make) ||
      /\b(leaf|bolt|taycan|mach-e|i3|i4|ix|id\.4|cooper se)\b/i.test(model),
    diesel: /diesel|\btdi\b/i.test(text + ' ' + (fuelType || '')),
    // Before OBD-II and cabin filters were common. An unknown year counts as modern.
    old: year > 0 && year < 1996,
  }
}

// code, category, description, wholesale price, brands, then options: core charge, quantity, when it applies.
function slots(engine, european) {
  const combustion = !engine.electric
  const filter = european ? ['Mann', 'Mahle', 'Bosch'] : ['Bosch', 'Denso', 'Mann']
  const chassis = european ? ['Lemförder', 'Febi', 'Meyle'] : ['Moog', 'Febi', 'Mevotech']
  const plugs = combustion && !engine.diesel
  const fits = engine.label ? ` (${engine.label})` : ''
  return [
    ['BPF', 'Brakes', 'Front Ceramic Brake Pad Set', 62, ['Brembo', 'Bosch', 'Textar']],
    ['BPR', 'Brakes', 'Rear Ceramic Brake Pad Set', 51, ['Brembo', 'Bosch', 'Textar']],
    ['ROF', 'Brakes', 'Front Vented Brake Rotor', 74, ['Brembo', 'Zimmermann', 'Bosch'], { qty: 2 }],
    ['ROR', 'Brakes', 'Rear Brake Rotor', 58, ['Brembo', 'Zimmermann', 'Bosch'], { qty: 2 }],
    ['OIL', 'Filters', 'Engine Oil Filter' + fits, 8.5, filter, { when: combustion }],
    ['AIR', 'Filters', 'Engine Air Filter' + fits, 17, filter, { when: combustion }],
    ['CAB', 'Filters', 'Cabin Air Filter', 19, filter, { when: !engine.old }],
    ['SPK', 'Ignition', 'Iridium Spark Plug', 11, ['NGK', 'Bosch', 'Denso'], { qty: engine.cylinders, when: plugs }],
    ['COI', 'Ignition', 'Ignition Coil', 39, ['Bosch', 'Delphi', 'Denso'], { qty: engine.old ? 1 : engine.cylinders, when: plugs }],
    ['GLO', 'Ignition', 'Diesel Glow Plug', 16, ['Bosch', 'NGK'], { qty: engine.cylinders, when: engine.diesel }],
    ['WPU', 'Cooling', 'Engine Water Pump' + fits, 96, ['Graf', 'Febi', 'Mahle'], { when: combustion }],
    ['EPU', 'Cooling', 'Electric Coolant Pump', 148, ['Bosch', 'Pierburg'], { when: engine.electric }],
    ['THR', 'Cooling', 'Thermostat Assembly' + fits, 43, ['Mahle', 'Wahler'], { when: combustion }],
    ['RAD', 'Cooling', 'Radiator', 178, ['Mahle', 'Nissens', 'Denso']],
    ['ALT', 'Electrical', 'Remanufactured Alternator', 238, ['Bosch', 'Denso'], { core: 65, when: combustion }],
    ['STA', 'Electrical', 'Remanufactured Starter Motor', 164, ['Bosch', 'Denso'], { core: 45, when: combustion }],
    ['BAT', 'Electrical', engine.electric ? '12V Auxiliary AGM Battery' : 'AGM Starting Battery', 169, ['Bosch', 'Varta'], { core: 22 }],
    ['CTL', 'Suspension', 'Front Lower Control Arm, Left', 112, chassis],
    ['CTR', 'Suspension', 'Front Lower Control Arm, Right', 112, chassis],
    ['SHF', 'Suspension', 'Front Shock Absorber', 118, ['Sachs', 'Bilstein', 'KYB'], { qty: 2 }],
    ['SHR', 'Suspension', 'Rear Shock Absorber', 87, ['Sachs', 'Bilstein', 'KYB'], { qty: 2 }],
    ['WBF', 'Suspension', 'Front Wheel Bearing', 69, ['FAG', 'SKF', 'Febi']],
    ['WBR', 'Suspension', 'Rear Wheel Bearing', 64, ['FAG', 'SKF', 'Febi']],
    ['BLT', 'Engine', 'Serpentine Belt' + fits, 27, ['Continental', 'Gates'], { when: combustion }],
    ['OXY', 'Engine', 'Upstream Oxygen Sensor', 79, ['Bosch', 'Denso', 'NGK'], { when: combustion && !engine.old && !engine.diesel }],
    ['FUE', 'Fuel', 'Electric Fuel Pump Assembly', 186, ['Bosch', 'Delphi', 'Denso'], { when: combustion }],
  ].filter(([, , , , , options]) => options?.when !== false)
}

/** 20 to 30 fictional parts for one vehicle. Vehicles alike in year, make, model and engine get the same ones. */
export function partsFor(vehicle) {
  const make = vehicle.make || ''
  const seed = [vehicle.year, make, vehicle.model, vehicle.engineSize].join('|').toUpperCase()
  const engine = engineOf(vehicle)
  const size = 0.85 + engine.cylinders * 0.04
  const tier = (TIERS.find(([pattern]) => pattern.test(make))?.[1] ?? 1) * size
  const base = slots(engine, EUROPEAN.test(make))
  const make1 = (slot, choice) => {
    const [code, category, description, cost, brands, options = {}] = slot
    const brandID = brands[(Math.floor(unit(seed + code) * brands.length) + choice) % brands.length]
    const id = seed + code + brandID
    const price = cents(cost * tier * (0.86 + unit(id + 'price') * 0.3))
    return {
      productID: `DEMO-${code}-${hash(id).toString('hex').slice(0, 6).toUpperCase()}`,
      brandID,
      productDesc: '[Demo] ' + description,
      price,
      listPrice: cents(Math.ceil(price * (1.6 + unit(id + 'list') * 0.3)) - 0.01),
      corePrice: options.core ?? 0,
      quantityAvail: 0,
      quantityReq: options.qty ?? 1,
      category,
    }
  }
  const goal = Math.max(22, Math.min(30, base.length + 2 + Math.floor(unit(seed + 'extra') * 4)))
  // A competing brand for some of the parts.
  const extra = [...base]
    .sort((a, b) => unit(seed + a[0] + 'second') - unit(seed + b[0] + 'second'))
    .slice(0, Math.max(0, goal - base.length))
  const parts = [...base.map((s) => make1(s, 0)), ...extra.map((s) => make1(s, 1))]
  // Two out of stock and three nearly so on every vehicle, whichever they fall on.
  const rank = [...parts].sort((a, b) => unit(a.productID + 'stock') - unit(b.productID + 'stock'))
  rank.forEach((part, i) => {
    part.quantityAvail =
      i < 2 ? 0 : i < 5 ? 1 + (i % 2) : 4 + Math.floor(unit(part.productID + 'qty') * 36)
  })
  return parts.sort((a, b) => a.category.localeCompare(b.category, 'en'))
}

/** One entry per valid VIN. Rows come newest first, so the newest record of a repeated VIN wins. */
export function buildCatalog(rows) {
  const vehicles = new Map()
  for (const row of rows) {
    const vin = (row.vin || '').trim().toUpperCase()
    if (VALID_VIN.test(vin) && !vehicles.has(vin)) vehicles.set(vin, row)
  }
  const lines = []
  for (const [vin, vehicle] of vehicles)
    for (const part of partsFor(vehicle)) lines.push(JSON.stringify({ vin, ...part }))
  return { lines, vins: vehicles.size }
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set')
  const root = process.env.DATA_ROOT || (existsSync('/app/data') ? '/app/data' : path.resolve('data'))
  const file =
    process.env.WORLDPAC_DEMO_FILE ||
    path.join(root, 'shopmonkey-staging', 'worldpac-demo', 'worldpac-demo.jsonl')
  const { default: pg } = await import('pg')
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    options: '-c default_transaction_read_only=on -c statement_timeout=30000',
  })
  await client.connect()
  let rows
  try {
    ;({ rows } = await client.query(
      'SELECT vin, year, make, model, "engineSize", "fuelType" FROM vehicles ORDER BY "updatedAt" DESC, id'
    ))
  } finally {
    await client.end()
  }
  const { lines, vins } = buildCatalog(rows)
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(file + '.new', lines.join('\n') + '\n', { mode: 0o600 })
  await chmod(file + '.new', 0o600)
  await rename(file + '.new', file)
  console.log(`Vehicles found: ${rows.length}\nUnique valid VINs: ${vins}\nDemo parts: ${lines.length}\nWritten to ${file}`)
}

// Run directly, or piped to `node -`. Not when a test imports it.
const entry = process.argv[1]
if (!entry || entry === '-' || import.meta.url === pathToFileURL(entry).href) await main()
