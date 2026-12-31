import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { vi, beforeEach, expect, it } from 'vitest'
import { ConfirmProvider } from '@/components/confirm-dialog'
import { OrderDialog } from '@/features/parts-orders/Components/OrderDialog'
import { PartsDesk } from '@/features/parts-orders/Components/PartsDesk'
import type { Desk } from '@/features/parts-orders/Components/PolicyForm'
import { type Order, customerPrice, invoiceLines, totals } from '@/features/parts-orders/Lib/model'

const m = vi.hoisted(() => ({
  search: vi.fn(),
  request: vi.fn(),
  decide: vi.fn(),
  place: vi.fn(),
  configure: vi.fn(),
  refresh: vi.fn(),
}))
vi.mock('@/features/parts-orders/Actions/orders', () => ({
  searchParts: m.search,
  requestParts: m.request,
  decideParts: m.decide,
  placeParts: m.place,
  configureParts: m.configure,
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }))

const part = {
  brandID: 'Bosch',
  productID: 'DEMO-1',
  productDesc: '[Demo] Rotor',
  price: 100,
  listPrice: 150,
  corePrice: 2,
  quantityAvail: 4,
}
const policy = {
  work: 'role:buyer',
  supplies: 'role:shop',
  basis: 'msrp' as const,
  percent: 20,
  allowSelfApproval: false,
}
const work = { id: 'wo', vehicleId: 'vehicle', label: 'WO-12', vehicle: '2019 Test' }
const actor = { id: 'tech', name: 'Technician' }
const order: Order = {
  id: 'be641f22-8a47-47ed-9c0a-557b749cff66',
  mode: 'demo',
  work,
  author: actor,
  kind: 'work',
  parts: [{ ...part, quantity: 1 }],
  state: 'pending',
  created: '2026-12-30T18:30:00.000Z',
  revision: 0,
  pricing: policy,
  purpose: '',
  connection: 'demo',
  history: [],
}
const desk: Desk = {
  viewer: {
    actor: { id: 'buyer', name: 'Buyer' },
    owner: false,
    work: true,
    supplies: true,
    approve: { work: true, supplies: false },
  },
  policy,
  choices: [],
  mode: 'demo',
  timeZone: 'America/Chicago',
  now: Date.now(),
  liveAllowed: false,
  percent: 20,
  orders: [order],
}
const catalog = {
  work,
  mode: 'demo',
  pricing: policy,
  parts: [part, { ...part, productDesc: '[Demo] Belt', productID: 'DEMO-2', quantityAvail: 0 }],
  stamp: 'e'.repeat(64),
  rejected: [{ id: order.id, note: 'Fitment unclear' }],
}
function show(ui: React.ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <ConfirmProvider>{ui}</ConfirmProvider>
    </QueryClientProvider>
  )
}
beforeEach(() => {
  vi.clearAllMocks()
  m.search.mockResolvedValue({ success: true, data: catalog })
  m.request.mockResolvedValue({ success: true, data: order })
  m.decide.mockResolvedValue({ success: true })
  m.place.mockResolvedValue({ success: true })
})
it('calculates markup on the selected basis, rounds once per unit, and keeps wholesale cost off the description', () => {
  expect(customerPrice(part, policy)).toBe(180)
  expect(customerPrice(part, { basis: 'cost', percent: 20 })).toBe(120)
  expect(customerPrice(part, { basis: 'higher', percent: 20 })).toBe(150)
  expect(customerPrice(part, { basis: 'higher', percent: 60 })).toBe(160)
  expect(customerPrice({ ...part, listPrice: null }, policy)).toBeNull()
  expect(customerPrice({ ...part, listPrice: 0.05 }, { basis: 'msrp', percent: 10 })).toBe(0.06)
  expect(totals([{ ...part, quantity: 3 }], policy)).toMatchObject({
    sell: 546,
    cost: 306,
    cores: 6,
  })
  const lines = invoiceLines(order)
  expect(lines[0].name).toContain('MSRP $150.00 · +20% on MSRP')
  expect(lines[0].name).not.toContain('$100')
  expect(lines[1].unitPrice).toBe(2)
  expect(invoiceLines({ ...order, kind: 'supplies', work: null })).toEqual([])
})
it('searches inside a saved work order and adds the selected quantity for approval only', async () => {
  show(<OrderDialog workId="wo" />)
  fireEvent.click(screen.getByRole('button', { name: 'Add parts' }))
  const dialog = within(await screen.findByRole('dialog'))
  const search = await dialog.findByRole('searchbox')
  await waitFor(() => expect(search).toHaveProperty('disabled', false))
  expect(dialog.getByText(/Fitment unclear/)).toBeTruthy()
  expect(dialog.getAllByRole('button', { name: 'Add' })[1]).toHaveProperty('disabled', true)
  fireEvent.change(search, { target: { value: 'bosch rotor' } })
  expect(dialog.getAllByRole('listitem')).toHaveLength(1)
  fireEvent.click(dialog.getByRole('button', { name: 'Add' }))
  fireEvent.change(dialog.getByRole('spinbutton'), { target: { value: '2' } })
  expect(dialog.getByText(/\$364.00/)).toBeTruthy()
  fireEvent.click(dialog.getByRole('button', { name: 'Add to invoice & request approval' }))
  await waitFor(() => expect(m.refresh).toHaveBeenCalled())
  expect(m.request).toHaveBeenCalledWith(
    expect.objectContaining({
      stamp: catalog.stamp,
      workId: 'wo',
      parts: [{ ...part, quantity: 2 }],
    })
  )
  expect(m.place).not.toHaveBeenCalled()
})
it('keeps the work-order dialog closed while the technician has unsaved edits', () => {
  show(<OrderDialog workId="wo" busy />)
  expect(screen.getByRole('button', { name: 'Add parts' })).toHaveProperty('disabled', true)
})
it('requires a purpose and sends no work-order ID for supplies', async () => {
  m.search.mockResolvedValue({ success: true, data: { ...catalog, work: null, rejected: [] } })
  show(<OrderDialog workId={null} />)
  fireEvent.click(screen.getByRole('button', { name: 'Request shop supplies' }))
  const dialog = within(await screen.findByRole('dialog'))
  await dialog.findByRole('searchbox')
  await waitFor(() =>
    expect(dialog.getAllByRole('button', { name: 'Add' })[0]).toHaveProperty('disabled', false)
  )
  fireEvent.click(dialog.getAllByRole('button', { name: 'Add' })[0])
  const submit = dialog.getByRole('button', { name: 'Request supplies' })
  expect(submit).toHaveProperty('disabled', true)
  fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'Bay 2' } })
  await waitFor(() => expect(submit).toHaveProperty('disabled', false))
  fireEvent.click(submit)
  await waitFor(() =>
    expect(m.request).toHaveBeenCalledWith(
      expect.objectContaining({ purpose: 'Bay 2', workId: null })
    )
  )
})
it('keeps bulk approval scoped to the visible work and role, excluding self and supplies', async () => {
  const second = { ...order, id: crypto.randomUUID(), work: { ...work, label: 'WO-13' } }
  show(
    <PartsDesk
      desk={{
        ...desk,
        orders: [
          order,
          second,
          { ...order, id: crypto.randomUUID(), work: null, kind: 'supplies', purpose: 'Towels' },
          { ...order, id: crypto.randomUUID(), author: desk.viewer.actor },
        ],
      }}
    />
  )
  expect(screen.getByRole('button', { name: 'Approve visible (2)' })).toBeTruthy()
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'WO-13' } })
  expect(screen.getByRole('link', { name: /WO-13/ }).getAttribute('href')).toBe(
    '/vehicles/vehicle/service/wo'
  )
  fireEvent.click(screen.getByRole('button', { name: 'Approve visible (1)' }))
  expect(m.decide).not.toHaveBeenCalled()
  fireEvent.click(
    within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Approve' })
  )
  await waitFor(() => expect(m.decide).toHaveBeenCalledTimes(1))
  expect(m.decide).toHaveBeenCalledWith(
    expect.objectContaining({ id: second.id, action: 'approve' })
  )
  expect(m.place).not.toHaveBeenCalled()
})
it('requires a separate confirmation for placement', async () => {
  show(
    <PartsDesk
      desk={{
        ...desk,
        orders: [
          { ...order, state: 'approved', approvedRole: policy.work, approvedBy: desk.viewer.actor },
        ],
      }}
    />
  )
  fireEvent.click(screen.getByRole('button', { name: 'Simulate order' }))
  fireEvent.click(
    within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' })
  )
  expect(m.place).not.toHaveBeenCalled()
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Simulate order' })).toHaveProperty('disabled', false)
  )
  fireEvent.click(screen.getByRole('button', { name: 'Simulate order' }))
  fireEvent.click(
    within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Simulate order' })
  )
  await waitFor(() => expect(m.place).toHaveBeenCalledWith({ id: order.id, revision: 0 }))
})
it('lets an owner preview cost pricing and assign different roles', async () => {
  m.configure.mockResolvedValue({ success: true })
  show(
    <PartsDesk
      desk={{
        ...desk,
        viewer: { ...desk.viewer, owner: true },
        policy: null,
        choices: [
          { key: 'role:buyer', name: 'Purchasing' },
          { key: 'role:shop', name: 'Operations' },
        ],
      }}
    />
  )
  expect(screen.getByText(/\$180.00/)).toBeTruthy()
  const [buy, shop, basis] = screen.getAllByRole('combobox')
  fireEvent.change(buy, { target: { value: 'role:buyer' } })
  fireEvent.change(shop, { target: { value: 'role:shop' } })
  fireEvent.change(basis, { target: { value: 'cost' } })
  expect(screen.getByText(/\$120.00/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }))
  await waitFor(() => expect(m.configure).toHaveBeenCalledWith({ ...policy, basis: 'cost' }))
})
