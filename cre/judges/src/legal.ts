export type Authority = { id: string; title: string; text: string }

const STOP_WORDS = new Set('a an and are as at be by for from in is it its of on or that the this to was with'.split(' '))
const words = (text: string) =>
	(text.toLowerCase().match(/[a-z0-9]+(?:-[0-9]+)?/g) ?? []).filter((word) => !STOP_WORDS.has(word))

/** The library is one Markdown file. Each "##" heading starts one authority. */
export const parseLibrary = (markdown: string): Authority[] =>
	markdown
		.split(/^## /m)
		.slice(1)
		.map((section, i) => {
			const [title = '', ...rest] = section.split('\n')
			return { id: `L${i + 1}`, title: title.trim(), text: rest.join('\n').trim() }
		})

/** Keyword search (BM25). Words in a title count three times. */
export const searchLibrary = (library: Authority[], query: string, limit: number): Authority[] => {
	const terms = [...new Set(words(query))]
	const documents = library.map(({ title, text }) => words(`${title} ${title} ${title} ${text}`))
	const average = documents.reduce((total, d) => total + d.length, 0) / (documents.length || 1)
	return library
		.map((authority, i) => {
			const document = documents[i] ?? []
			let score = 0
			for (const term of terms) {
				const count = document.filter((word) => word === term).length
				if (!count) continue
				const containing = documents.filter((d) => d.includes(term)).length
				const rarity = Math.log(1 + (documents.length - containing + 0.5) / (containing + 0.5))
				score += (rarity * count * 2.2) / (count + 1.2 * (0.25 + (0.75 * document.length) / average))
			}
			return { authority, score }
		})
		.filter(({ score }) => score > 0)
		.sort((a, b) => b.score - a.score)
		.slice(0, limit)
		.map(({ authority }) => authority)
}
