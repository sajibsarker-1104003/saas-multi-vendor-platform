export interface ConsignmentInput {
  subOrderId: string;
  orderGroupId: string;
  sellerId: string;
}

/** One adapter per courier company. Pathao / Steadfast / RedX adapters will implement this later. */
export interface CourierAdapter {
  readonly name: string;
  createConsignment(input: ConsignmentInput): Promise<{ consignmentId: string }>;
}

/** Dev only: pretends a courier accepted the parcel. Refused in production, like the payment mock. */
export class DevMockCourierAdapter implements CourierAdapter {
  readonly name = 'dev-mock';

  async createConsignment(input: ConsignmentInput): Promise<{ consignmentId: string }> {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('dev-mock courier is disabled in production');
    }
    return { consignmentId: `MOCK-${input.subOrderId}` };
  }
}
