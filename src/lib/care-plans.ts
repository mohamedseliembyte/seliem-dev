export const CARE_PLANS = {
  basic: { name: 'Basic', month: 3000, year: 30000 },
  pro: { name: 'Pro', month: 7900, year: 79000 },
  ultra: { name: 'Ultra', month: 14900, year: 149000 },
} as const

export type CarePlan = keyof typeof CARE_PLANS
export type CareInterval = 'month' | 'year'
