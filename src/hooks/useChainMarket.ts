import { useQuery } from "@tanstack/react-query";
import { readPricingInfo, type ChainMarketPrice } from "@/lib/v11";

/**
 * The market prices kept on a v11 chain by the release agent (contract revision 4), and whether that chain's contract
 * has market pricing at all. Before the upgrade `supported` is false and the site offers fixed prices only.
 */
export function useChainMarket(chain: string | undefined) {
  const q = useQuery({
    queryKey: ["chain-market", chain],
    queryFn: () => readPricingInfo(chain!),
    enabled: !!chain,
    staleTime: 30 * 1000,
    refetchInterval: 60 * 1000,
    retry: 1,
  });
  return { supported: !!q.data?.supported, prices: (q.data?.prices ?? {}) as Record<string, ChainMarketPrice>, isLoading: q.isLoading };
}
