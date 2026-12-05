declare module 'spdx-expression-parse' {
  type SpdxNode =
    | { license: string; plus?: boolean; exception?: string }
    | { conjunction: string; left: SpdxNode; right: SpdxNode }

  export default function parse(expression: string): SpdxNode
}
