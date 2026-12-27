// Only what the page needs of messages.ts, without the checks that only the Mac makes (and the package they use).
export type { MacMessage, PhoneCard, PhoneTask } from '../src/typescript/phone/messages'

/** As in messages.ts, where the Mac checks it. */
export const MAX_REQUEST = 4000
