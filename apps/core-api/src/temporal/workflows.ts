import { condition, defineSignal, setHandler } from '@temporalio/workflow';

export const paymentResultSignal = defineSignal<[{ status: 'SUCCEEDED' | 'FAILED' | 'CANCELLED' }]>('paymentResult');

export async function checkoutSagaWorkflow(input: {
  orderGroupId: string;
}): Promise<{ orderGroupId: string; status: string }> {
  let result: { status: string } | undefined;
  setHandler(paymentResultSignal, (r) => {
    result = r;
  });
  const gotResult = await condition(() => result !== undefined, '15 minutes');
  return {
    orderGroupId: input.orderGroupId,
    status: gotResult && result ? result.status : 'TIMED_OUT',
  };
}
