import bwipJs from 'bwip-js'

type BwipSvgOptions = Parameters<typeof bwipJs.toSVG>[0]

/**
 * Render a Code 128 barcode as an inline SVG. The value comes from the
 * backend (`/db/products/next-barcode` or the saved product row); this helper
 * only draws it for the Add Product preview and never generates identities.
 */
export function code128Svg(text: string): string | null {
  const value = String(text ?? '').trim()
  if (!value) return null
  try {
    const svg = bwipJs.toSVG({
      bcid: 'code128',
      text: value,
      scale: 2,
      height: 10,
      includetext: false,
      barcolor: '000000',
      backgroundcolor: 'FFFFFF',
      paddingwidth: 4,
      paddingheight: 4,
    } as unknown as BwipSvgOptions)
    return svg.replace(
      /<svg\s+/,
      '<svg width="100%" height="100%" preserveAspectRatio="xMidYMid meet" ',
    )
  } catch {
    return null
  }
}
