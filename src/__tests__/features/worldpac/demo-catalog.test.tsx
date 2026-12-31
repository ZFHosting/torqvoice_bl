import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { DemoCatalog } from '@/features/worldpac-demo/Components/DemoCatalog'

const m = vi.hoisted(() => ({ load: vi.fn(), send: vi.fn() }))
vi.mock('@/features/worldpac-demo/Actions/demoCatalog', () => ({
  demoCatalog: m.load,
  exportDemoParts: m.send,
}))

const part = (over: object) => ({
  productID: 'DEMO-BPF-1',
  brandID: 'Brembo',
  productDesc: '[Demo] Front Brake Pads',
  category: 'Brakes',
  price: 50,
  listPrice: 99.99,
  corePrice: 0,
  quantityAvail: 12,
  quantityReq: 1,
  sellPrice: 70,
  ...over,
})
const catalog = {
  vin: 'TESTV1N0000000001',
  vehicle: '2012 Mini Cooper S',
  generated: true,
  markup: 40,
  parts: [
    part({}),
    part({
      productID: 'DEMO-ALT-2',
      brandID: 'Bosch',
      productDesc: '[Demo] Alternator',
      category: 'Electrical',
      corePrice: 65,
      sellPrice: 280,
    }),
    part({ productID: 'DEMO-RAD-3', productDesc: '[Demo] Radiator', quantityAvail: 0 }),
  ],
}
const exported = vi.fn()
const show = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DemoCatalog sessionKey="k" onExported={exported} />
    </QueryClientProvider>
  )
beforeEach(() => {
  vi.clearAllMocks()
  m.load.mockResolvedValue({ success: true, data: catalog })
  m.send.mockResolvedValue({ success: true })
})

it('searches by description, manufacturer, category and part number', async () => {
  show()
  const search = await screen.findByRole('searchbox')
  for (const [text, found] of [
    ['alternator', 'DEMO-ALT-2'],
    ['BOSCH', 'DEMO-ALT-2'],
    ['electrical', 'DEMO-ALT-2'],
    ['demo-bpf', 'DEMO-BPF-1'],
    ['brembo pads', 'DEMO-BPF-1'],
  ]) {
    fireEvent.change(search, { target: { value: text } })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByRole('listitem').textContent).toContain(found)
  }
})

it('shows prices, cores and stock, and does not offer a part that is out of stock', async () => {
  show()
  const rows = await screen.findAllByRole('listitem')
  expect(rows[0].textContent).toMatch(/Cost \$50\.00.*List \$99\.99.*Sell \$70\.00.*12 in stock/)
  expect(rows[1].textContent).toContain('Core $65.00')
  expect(rows[2].textContent).toContain('Out of stock')
  expect((screen.getAllByRole('checkbox')[2] as HTMLButtonElement).disabled).toBe(true)
})

it('exports several parts with the quantities entered, and keeps them through a search', async () => {
  show()
  const boxes = await screen.findAllByRole('checkbox')
  const button = screen.getByRole('button', { name: 'Export Selected Parts' }) as HTMLButtonElement
  expect(button.disabled).toBe(true)
  fireEvent.click(boxes[0])
  fireEvent.click(boxes[1])
  const quantity = screen.getByLabelText('Quantity of DEMO-BPF-1')
  fireEvent.change(quantity, { target: { value: '' } })
  expect(button.disabled).toBe(true)
  fireEvent.change(quantity, { target: { value: '3' } })
  // 3 x 70 + 1 x (280 + 65)
  expect(screen.getByText(/2 parts selected · \$555\.00/)).toBeTruthy()
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'radiator' } })
  fireEvent.click(button)
  await waitFor(() => expect(exported).toHaveBeenCalledTimes(1))
  expect(m.send).toHaveBeenCalledWith('k', [
    { productID: 'DEMO-BPF-1', quantity: 3 },
    { productID: 'DEMO-ALT-2', quantity: 1 },
  ])
})

it('says why there is nothing to choose', async () => {
  m.load.mockResolvedValue({ success: true, data: { ...catalog, vin: null, parts: [] } })
  const first = show()
  expect((await screen.findByRole('alert')).textContent).toContain('no vehicle with a VIN')
  first.unmount()
  m.load.mockResolvedValue({ success: true, data: { ...catalog, generated: false, parts: [] } })
  show()
  expect((await screen.findByRole('alert')).textContent).toContain('not been generated')
})
