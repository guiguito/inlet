import { AlreadyExistsException, CreateConfigurationSetCommand, CreateConfigurationSetEventDestinationCommand, UpdateConfigurationSetEventDestinationCommand, type EventType } from '@aws-sdk/client-sesv2';
import { CreateTopicCommand, SetTopicAttributesCommand, SubscribeCommand } from '@aws-sdk/client-sns';
import { CreateQueueCommand, GetQueueUrlCommand, SetQueueAttributesCommand } from '@aws-sdk/client-sqs';
import { ProviderRefusal, type EventSetUp } from './contract.js';
import { readQueueUrl, refusal, type SesClients } from './ses-clients.js';

/**
 * "Set up events" (EM-283): a configuration set that publishes to a topic, and a queue that the topic feeds. All
 * three have the name of the connection, so that doing it again changes nothing and repairs what was changed.
 */

/** EM-284: without openings and clicks, which would make SES rewrite links. */
export const PUBLISHED: EventType[] = ['SEND', 'DELIVERY', 'DELIVERY_DELAY', 'BOUNCE', 'COMPLAINT', 'REJECT', 'RENDERING_FAILURE'];
const DESTINATION = 'inlet';
/** 14 days, the most SQS keeps: what a stop of Inlet may last. */
const RETENTION_SECONDS = 1_209_600;
const VISIBILITY_SECONDS = 60;

export const resourceName = (connectionId: string): string => `inlet-${connectionId}`;

/** Only this configuration set, of this account, may write to the topic, and only the topic to the queue. */
const topicPolicy = (topicArn: unknown, accountId: unknown, configurationSetArn: unknown) => ({
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Principal: { Service: 'ses.amazonaws.com' }, Action: 'sns:Publish', Resource: topicArn, Condition: { StringEquals: { 'AWS:SourceAccount': accountId, 'AWS:SourceArn': configurationSetArn } } }],
});
const queuePolicy = (queueArn: unknown, topicArn: unknown) => ({
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Principal: { Service: 'sns.amazonaws.com' }, Action: 'sqs:SendMessage', Resource: queueArn, Condition: { ArnEquals: { 'aws:SourceArn': topicArn } } }],
});

/** The same three, for whoever would rather not give the credential the right to create them. */
export function cloudFormationTemplate(name: string): string {
  const ref = (Ref: string) => ({ Ref });
  const arn = (of: string) => ({ 'Fn::GetAtt': [of, 'Arn'] });
  return JSON.stringify(
    {
      AWSTemplateFormatVersion: '2010-09-09',
      Description: 'Inlet: brings the events of Amazon SES (deliveries, bounces, complaints) to a queue that Inlet reads.',
      Resources: {
        Topic: { Type: 'AWS::SNS::Topic', Properties: { TopicName: name } },
        TopicPolicy: {
          Type: 'AWS::SNS::TopicPolicy',
          Properties: { Topics: [ref('Topic')], PolicyDocument: topicPolicy(ref('Topic'), ref('AWS::AccountId'), { 'Fn::Sub': `arn:\${AWS::Partition}:ses:\${AWS::Region}:\${AWS::AccountId}:configuration-set/${name}` }) },
        },
        Queue: { Type: 'AWS::SQS::Queue', Properties: { QueueName: name, MessageRetentionPeriod: RETENTION_SECONDS, VisibilityTimeout: VISIBILITY_SECONDS, SqsManagedSseEnabled: true } },
        QueuePolicy: { Type: 'AWS::SQS::QueuePolicy', Properties: { Queues: [ref('Queue')], PolicyDocument: queuePolicy(arn('Queue'), ref('Topic')) } },
        Subscription: { Type: 'AWS::SNS::Subscription', DependsOn: 'QueuePolicy', Properties: { TopicArn: ref('Topic'), Protocol: 'sqs', Endpoint: arn('Queue') } },
        ConfigurationSet: { Type: 'AWS::SES::ConfigurationSet', Properties: { Name: name } },
        EventDestination: {
          Type: 'AWS::SES::ConfigurationSetEventDestination',
          DependsOn: 'TopicPolicy',
          Properties: {
            ConfigurationSetName: ref('ConfigurationSet'),
            EventDestination: { Name: DESTINATION, Enabled: true, MatchingEventTypes: PUBLISHED.map((type) => type.toLowerCase().replace(/_(.)/g, (_, letter: string) => letter.toUpperCase())), SnsDestination: { TopicARN: ref('Topic') } },
          },
        },
      },
      Outputs: {
        ConfigurationSet: { Description: 'Enter it in Inlet as the configuration set.', Value: ref('ConfigurationSet') },
        QueueAddress: { Description: 'Enter it in Inlet as the address of the queue.', Value: ref('Queue') },
      },
    },
    null,
    2,
  );
}

/** Creates it, or answers false when it is there already. */
async function created(work: Promise<unknown>): Promise<boolean> {
  try {
    await work;
    return true;
  } catch (error) {
    if (error instanceof AlreadyExistsException) return false;
    throw error;
  }
}

export function eventSetUp(clients: SesClients, connectionId: string): EventSetUp {
  const name = resourceName(connectionId);
  const [topic, queue, set] = [{ kind: 'SNS topic', name }, { kind: 'SQS queue', name }, { kind: 'SES configuration set', name }];
  const resources = [topic, queue, set];
  return {
    preview: () => ({
      resources, template: cloudFormationTemplate(name),
      templateSteps: ['In the AWS console, in the region of this connection, open CloudFormation. Press Create stack, choose to upload a template file, and give it a file with what is below.', 'When the stack is complete, open its Outputs. There are two: ConfigurationSet and QueueAddress.'],
    }),
    run: async (abortSignal, made = () => undefined) => {
      const { ses, sns, sqs } = clients;
      const options = { abortSignal };
      try {
        const { TopicArn: topicArn = '' } = await sns.send(new CreateTopicCommand({ Name: name }), options);
        made(topic);
        const [, partition, , region, accountId] = topicArn.split(':');
        const queueArn = `arn:${partition}:sqs:${region}:${accountId}:${name}`;
        const topicAttribute = { TopicArn: topicArn, AttributeName: 'Policy', AttributeValue: JSON.stringify(topicPolicy(topicArn, accountId, `arn:${partition}:ses:${region}:${accountId}:configuration-set/${name}`)) };
        await sns.send(new SetTopicAttributesCommand(topicAttribute), options);
        // The policy with the queue: one changed afterwards takes up to a minute, and SNS does not try a refused message again.
        const Attributes = { Policy: JSON.stringify(queuePolicy(queueArn, topicArn)), MessageRetentionPeriod: String(RETENTION_SECONDS), VisibilityTimeout: String(VISIBILITY_SECONDS), SqsManagedSseEnabled: 'true' };
        const queueUrl = await sqs.send(new CreateQueueCommand({ QueueName: name, Attributes }), options).then(
          ({ QueueUrl }) => QueueUrl,
          async (error: unknown) => {
            // It is there, with something changed.
            if (!/^QueueNameExists/.test((error as Error).name)) throw error;
            const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: name }), options);
            await sqs.send(new SetQueueAttributesCommand({ QueueUrl, Attributes }), options);
            return QueueUrl;
          },
        );
        made(queue);
        if (!readQueueUrl(queueUrl)) throw new ProviderRefusal('AWS answered with an address that is not one of a queue.');
        await sns.send(new SubscribeCommand({ TopicArn: topicArn, Protocol: 'sqs', Endpoint: queueArn }), options);
        await created(ses.send(new CreateConfigurationSetCommand({ ConfigurationSetName: name }), options));
        made(set);
        const destination = { ConfigurationSetName: name, EventDestinationName: DESTINATION, EventDestination: { Enabled: true, MatchingEventTypes: PUBLISHED, SnsDestination: { TopicArn: topicArn } } };
        if (!(await created(ses.send(new CreateConfigurationSetEventDestinationCommand(destination), options)))) await ses.send(new UpdateConfigurationSetEventDestinationCommand(destination), options);
        return { settings: { configurationSet: name, queueUrl }, resources };
      } catch (error) {
        if (error instanceof ProviderRefusal) throw error;
        return refusal(error);
      }
    },
  };
}
