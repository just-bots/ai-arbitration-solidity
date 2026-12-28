/** Exact fractions, because Wei amounts are too large for ordinary numbers. */
type Fraction = { n: bigint; d: bigint }

const MAX_LENGTH = 500

const gcd = (a: bigint, b: bigint): bigint => {
	while (b) [a, b] = [b, a % b]
	return a < 0n ? -a : a
}

const fraction = (n: bigint, d: bigint): Fraction => {
	if (d === 0n) throw new Error('division by zero')
	const g = gcd(n, d) || 1n
	return d < 0n ? { n: -n / g, d: -d / g } : { n: n / g, d: d / g }
}

/** Evaluates + - * / and brackets exactly. Anything else is refused. */
export const calculate = (expression: string): string => {
	if (expression.length > MAX_LENGTH) throw new Error('expression too long')
	if (/[^\d\s.+\-*/()]/.test(expression)) throw new Error('only numbers, + - * / and brackets are allowed')
	const tokens = expression.match(/\d+(?:\.\d+)?|[+\-*/()]/g) ?? []
	if (tokens.join('') !== expression.replace(/\s/g, '')) throw new Error('not a valid expression')
	let i = 0

	const factor = (): Fraction => {
		const token = tokens[i++]
		if (token === '-') {
			const value = factor()
			return { n: -value.n, d: value.d }
		}
		if (token === '+') return factor()
		if (token === '(') {
			const value = sum()
			if (tokens[i++] !== ')') throw new Error('missing bracket')
			return value
		}
		if (!token || !/^\d/.test(token)) throw new Error('not a valid expression')
		const [whole = '', decimals = ''] = token.split('.')
		return fraction(BigInt(whole + decimals), 10n ** BigInt(decimals.length))
	}
	const product = (): Fraction => {
		let left = factor()
		while (tokens[i] === '*' || tokens[i] === '/') {
			const times = tokens[i++] === '*'
			const right = factor()
			left = times ? fraction(left.n * right.n, left.d * right.d) : fraction(left.n * right.d, left.d * right.n)
		}
		return left
	}
	const sum = (): Fraction => {
		let left = product()
		while (tokens[i] === '+' || tokens[i] === '-') {
			const sign = tokens[i++] === '+' ? 1n : -1n
			const right = product()
			left = fraction(left.n * right.d + sign * right.n * left.d, left.d * right.d)
		}
		return left
	}

	const { n, d } = sum()
	if (i !== tokens.length) throw new Error('not a valid expression')
	return d === 1n ? `${n}` : `${n}/${d}, which is ${n / d} when rounded toward zero`
}
