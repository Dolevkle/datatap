import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";

export const testClient = (endpoint: string) =>
  new S3Client({
    endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });

export const freshBucket = async (client: S3Client) => {
  const bucket = `datatap-${crypto.randomUUID()}`;
  await client.send(new CreateBucketCommand({ Bucket: bucket }));

  return bucket;
};
