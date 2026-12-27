/// <reference lib="dom" />
// The one pairing this phone keeps, in the browser's own database: unlike localStorage, it can hold a key that the
// page may use but not read.

import type { Pairing } from './line'

const STORE = 'pairing'

function run<T>({
	mode,
	work,
}: {
	mode: IDBTransactionMode
	work: (store: IDBObjectStore) => IDBRequest<T>
}): Promise<T> {
	return new Promise((resolve, reject) => {
		const opening = indexedDB.open('bol', 1)
		opening.onupgradeneeded = () => opening.result.createObjectStore(STORE)
		opening.onerror = () => reject(opening.error)
		opening.onsuccess = () => {
			const db = opening.result
			const transaction = db.transaction(STORE, mode)
			const request = work(transaction.objectStore(STORE))
			transaction.oncomplete = () => {
				db.close()
				resolve(request.result)
			}
			transaction.onerror = transaction.onabort = () => reject(transaction.error)
		}
	})
}

export const loadPairing = async (): Promise<Pairing | null> =>
	(await run<Pairing | undefined>({ mode: 'readonly', work: (store) => store.get(STORE) }).catch(() => undefined)) ??
	null
export const savePairing = ({ pairing }: { pairing: Pairing }) =>
	run({ mode: 'readwrite', work: (store) => store.put(pairing, STORE) })
export const forgetPairing = () => run({ mode: 'readwrite', work: (store) => store.delete(STORE) })
