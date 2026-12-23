import { BadRequestException } from '@nestjs/common';
import { isDateString } from 'class-validator';

type Question = { key: string; label: string; type: 'text' | 'number' | 'date' | 'select'; options?: string[] };
type Category = { name: string; aliases: string[]; specs: Question[]; checks: Question[] };
const text = (key: string, label: string): Question => ({ key, label, type: 'text' });
const number = (key: string, label: string): Question => ({ key, label, type: 'number' });
const date = (key: string, label: string): Question => ({ key, label, type: 'date' });
const select = (key: string, label: string, ...options: string[]): Question => ({ key, label, type: 'select', options });
const check = (key: string, label: string) => select(key, label, 'Yes', 'No', 'Not applicable');

export const equipmentTypes: Category[] = [
  {
    name: 'Table', aliases: ['Desk', 'Tables', 'Office table', 'Office desk'],
    specs: [
      select('style', 'Table type', 'Office desk', 'Meeting table', 'Reception desk', 'Work table', 'Other'),
      text('material', 'Material'), number('length', 'Length (cm)'), number('width', 'Width (cm)'),
      number('height', 'Height (cm)'), number('seats', 'Seating capacity'),
    ],
    checks: [check('stable', 'Are the legs and frame stable?'), check('intact', 'Is the surface free of damage?')],
  },
  {
    name: 'Voltage stabilizer', aliases: ['Stabilizer', 'Stabiliser', 'Voltage stabiliser', 'AVR'],
    specs: [number('rating', 'Rated capacity (VA)'), text('input', 'Input voltage range (V)'),
      number('output', 'Output voltage (V)'), text('load', 'Equipment protected')],
    checks: [check('overload', 'Is overload protection working?'), date('tested', 'Last voltage test')],
  },
  {
    name: 'Refrigerator', aliases: ['Fridge', 'Fridges', 'Frige'],
    specs: [select('style', 'Refrigerator type', 'Single door', 'Double door', 'Mini fridge', 'Display fridge', 'Other'),
      number('litres', 'Capacity (litres)'), text('refrigerant', 'Refrigerant type'), number('power', 'Rated power (W)')],
    checks: [check('cooling', 'Is the unit cooling correctly?'), check('seal', 'Are the door seals intact?'), date('service', 'Last service')],
  },
  {
    name: 'Generator', aliases: ['Genset', 'Power generator'],
    specs: [select('fuel', 'Fuel type', 'Diesel', 'Petrol', 'Gas', 'Dual fuel', 'Other'), number('rating', 'Rated output (kVA)'),
      select('phase', 'Phase', 'Single phase', 'Three phase'), number('tank', 'Tank capacity (litres)'), number('hours', 'Running hours')],
    checks: [date('oil', 'Last oil change'), date('loadTest', 'Last load test'), number('nextHours', 'Next service at (hours)')],
  },
  {
    name: 'Fire extinguisher', aliases: ['Extinguisher', 'Fire extinguisher cylinder'],
    specs: [select('agent', 'Extinguishing agent', 'Dry powder', 'CO₂', 'Foam', 'Water', 'Wet chemical', 'Other'),
      text('rating', 'Fire class / rating'), text('charge', 'Charge size (kg or L)'), text('mount', 'Mounting point')],
    checks: [check('seal', 'Is the safety seal intact?'), check('pressure', 'Is the pressure gauge in range?'),
      date('refill', 'Last refill'), date('expiry', 'Expiry date'), date('hydro', 'Next pressure test')],
  },
  {
    name: 'Air conditioner', aliases: ['AC', 'A/C', 'Air conditioning', 'Aircon'],
    specs: [select('style', 'AC type', 'Split', 'Window', 'Portable', 'Cassette', 'Central', 'Other'),
      number('capacity', 'Cooling capacity (BTU/h)'), text('refrigerant', 'Refrigerant type'),
      check('inverter', 'Inverter model?'), text('outdoor', 'Outdoor unit serial number')],
    checks: [date('filter', 'Last filter cleaning'), date('service', 'Last service'), check('drain', 'Is the drain clear?')],
  },
  {
    name: 'Fan', aliases: ['Ceiling fan', 'Standing fan', 'Desk fan', 'Wall fan'],
    specs: [select('style', 'Fan type', 'Ceiling', 'Standing', 'Desk', 'Wall', 'Exhaust', 'Other'),
      number('diameter', 'Blade diameter (cm)'), number('speeds', 'Number of speeds'), number('power', 'Rated power (W)')],
    checks: [check('guard', 'Is the blade guard intact?'), check('mount', 'Is the base or mounting secure?')],
  },
];

export function categoryFor(kind: string) {
  return equipmentTypes.find(item => [item.name, ...item.aliases].some(v => v.toLowerCase() === kind.trim().toLowerCase()));
}

export function assetFields(kind: string, serial: string | null | undefined, raw?: string, previousKind?: string) {
  const type = categoryFor(kind);
  const normalized = serial?.trim().toUpperCase() || null;
  if (!type && !normalized) throw new BadRequestException('Enter the manufacturer serial number');
  const base = { kind: type?.name ?? kind.trim(), serial: normalized };
  if (raw === undefined && previousKind && categoryFor(previousKind) === type) return base;
  let parsed: unknown;
  try { parsed = JSON.parse(raw ?? '{}'); } catch { throw new BadRequestException('Invalid equipment specifications'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new BadRequestException('Invalid equipment specifications');
  const specifications: Record<string, string> = {};
  const questions = type ? [...type.specs, ...type.checks] : [];
  for (const [key, value] of Object.entries(parsed)) {
    const field = questions.find(q => q.key === key);
    if (!field || typeof value !== 'string' || value.length > 160) throw new BadRequestException('Unexpected equipment field');
    const v = value.trim();
    if (!v) continue;
    if ((field.type === 'number' && !/^\d{1,12}(\.\d{1,3})?$/.test(v)) ||
        (field.type === 'date' && (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !isDateString(v, { strict: true }))) ||
        (field.type === 'select' && !field.options?.includes(v))) throw new BadRequestException('Check ' + field.label);
    specifications[key] = v;
  }
  return { ...base, specifications };
}
