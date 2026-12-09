/**
 * Shared React Query client singleton used by both the desktop root `QueryClientProvider`
 * and headless command modules (with a clean reset helper for isolated unit tests).
 */
import { QueryClient, QueryClientContext } from "@tanstack/react-query";
import { useContext } from "react";

export const appQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
    },
  },
});

// Returns the active context QueryClient when mounted inside QueryClientProvider, else the shared appQueryClient.
export function useSafeQueryClient(): QueryClient {
  return useContext(QueryClientContext) ?? appQueryClient;
}

// Clears cached entries on the shared QueryClient between isolated unit tests.
export function clearAppQueryClient(): void {
  appQueryClient.clear();
}
