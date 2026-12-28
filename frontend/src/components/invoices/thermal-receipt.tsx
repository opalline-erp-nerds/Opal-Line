import { THERMAL_RECEIPT_CSS, type ThermalReceiptModel } from '@/lib/thermalReceipt'

/**
 * The 80mm thermal roll itself — the ONE markup source for the receipt.
 *
 * `buildThermalReceiptHtml` (lib/thermalReceipt.ts) renders this component
 * into the printable document, so the printed roll and anything previewed in
 * the app can never drift apart. Everything else about the receipt — the
 * model, the page CSS and the print helpers — lives in the lib module, which
 * keeps this file exporting nothing but a component (Fast Refresh stays
 * intact).
 */
export function ThermalReceipt({ model }: { model: ThermalReceiptModel }) {
  return (
    <>
      <style>{THERMAL_RECEIPT_CSS}</style>
      <div className="ol-thermal" data-testid="thermal-receipt">
        <div className="store">{model.storeName}</div>
        <div className="subtitle">{model.subtitle}</div>
        <div className="address">{model.address}</div>
        <div className="split">
          <span>GST No: {model.gstNo}</span>
          <span>Phone: {model.phone}</span>
        </div>

        <hr />

        <div>
          <div className="left">Bill No : {model.billNo}</div>
          <div className="inline">
            <span>Date : {model.date}</span>
            <span>Time : {model.time}</span>
          </div>
          <div className="left">To : {model.customer ?? '—'}</div>
          {model.customerNote ? <div className="left indent">{model.customerNote}</div> : null}
        </div>

        <hr />

        <table>
          {/* Fixed widths are what keep five columns from collapsing into one
              another on 72mm of paper. The description column takes the lion's
              share (40%) so a product name stays on one or two lines instead of
              being crushed into "Descriptio / n"; the numeric columns are sized
              for the figures a bill actually carries (4,300.00 / 24,271.84). */}
          <colgroup>
            <col style={{ width: '40%' }} />
            <col style={{ width: '10%' }} />
            <col style={{ width: '16%' }} />
            <col style={{ width: '16%' }} />
            <col style={{ width: '18%' }} />
          </colgroup>
          <thead>
            <tr>
              <th>Item Description</th>
              <th className="num">Unit</th>
              <th className="num">MRP</th>
              <th className="num">Rate</th>
              <th className="num">Value</th>
            </tr>
          </thead>
          <tbody>
            {model.items.map((item, idx) => (
              <tr key={`${item.description}-${idx}`}>
                <td className="desc">
                  {item.description}
                  {item.subNote ? <div className="subnote">{item.subNote}</div> : null}
                </td>
                <td className="num">{item.unit}</td>
                <td className="num">{item.mrp}</td>
                <td className="num">{item.rate}</td>
                <td className="num">{item.value}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <hr />

        <div className="cols">
          <div>
            <div className="line">
              <span>Paymode</span>
              <span>: {model.paymode}</span>
            </div>
            <div className="line bold">
              <span>Paid Amt</span>
              <span>: {model.paidAmt}</span>
            </div>
            <div className="line">
              <span>Balance</span>
              <span>: {model.balance}</span>
            </div>
          </div>
          <div>
            <div className="line bold">
              <span>Total Qty</span>
              <span>: {model.totalQty}</span>
            </div>
            <div className="line">
              <span>Total Items</span>
              <span>: {model.totalItems}</span>
            </div>
            <div className="line bold">
              <span>Gross Value</span>
              <span>: {model.gross}</span>
            </div>
            {model.discount ? (
              <div className="line">
                <span>Discount</span>
                <span>: {model.discount}</span>
              </div>
            ) : null}
            {model.gstLines.map((line) => (
              <div className="line" key={line.label}>
                <span>{line.label}</span>
                <span>: {line.value}</span>
              </div>
            ))}
            <div className="line">
              <span>Round Off</span>
              <span>: {model.roundOff}</span>
            </div>
          </div>
        </div>

        <hr />

        <div className="grand">₹{model.grandTotal}</div>

        <hr />

        <div className="terms-label">Terms and Conditions :</div>
        <ul className="terms">
          {model.terms.map((term) => (
            <li key={term}>{term}</li>
          ))}
        </ul>
        <div className="closing">{model.closing}</div>
      </div>
    </>
  )
}
