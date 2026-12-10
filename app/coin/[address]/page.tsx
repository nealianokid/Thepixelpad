import { CoinPageClient } from "./CoinPageClient";

export default async function CoinPage({
  params,
}: {
  params: Promise<{ address: string }>;
}) {
  const { address } = await params;
  return <CoinPageClient address={address} />;
}
