import { authorization, baseURL } from './config.js'

// Orval's mutator is its only request hook, so it is where the Orval client sets `authorization`.
export async function customFetch<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`${baseURL}${url}`, {
    ...options,
    headers: { ...(options?.headers as Record<string, string>), authorization },
  })
  return (await response.json()) as T
}
