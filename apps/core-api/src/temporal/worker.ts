import { NativeConnection, Worker } from '@temporalio/worker';
import { createActivities } from './activities';

async function run() {
  const taskQueue = process.env.TEMPORAL_TASK_QUEUE || 'checkout';
  const connection = await NativeConnection.connect({
    address: process.env.TEMPORAL_ADDRESS || 'localhost:7233',
  });
  const worker = await Worker.create({
    connection,
    namespace: process.env.TEMPORAL_NAMESPACE || 'default',
    taskQueue,
    workflowsPath: require.resolve('./workflows'),
    activities: createActivities(),
  });
  console.log(`Temporal worker running on queue ${taskQueue}`);
  await worker.run();
}

run().catch((err) => {
  console.error('Temporal worker failed:', err);
  process.exit(1);
});
