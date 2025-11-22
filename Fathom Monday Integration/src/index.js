// Test data
const req = require("./data-webhook.json");

// Imports
const moment = require("moment");
const axios = require("axios");
require("dotenv").config();

const { contactBoard, meetingBoard } = require("./monday-board-data.json");

const mondayQuery = {
  method: "post",
  url: "https://api.monday.com/v2/",
  headers: {
    Authorization: process.env.MONDAY_API_KEY,
    "API-Version": "2025-10",
    "Content-Type": "application/json",
  },
};

/**
 * Returns meeting speakers (or participates) instead of actual attendees.
 * Since you must engage in dialog to be included into the transcript.
 * @param {{transcript: [{speaker: {display_name: string, matched_calendar_invitee_email: string}}]}} meeting
 * @returns {{email: string, name: string}}
 */
function getMeetingAttendees(meeting) {
  return meeting.transcript.reduce((acc, event) => {
    const speaker = event.speaker;

    if (!speaker.matched_calendar_invitee_email) return acc;

    const speakerInAcc = acc.find((accSpeaker) => {
      return accSpeaker.email == speaker.matched_calendar_invitee_email;
    });

    return speakerInAcc
      ? acc
      : acc.concat({
          name: speaker.display_name,
          email: speaker.matched_calendar_invitee_email,
        });
  }, []);
}

function getDateColumnValue(date) {
  if (date == null) return;
  const mDate = moment(date);

  if (!mDate.isValid()) return;
  return mDate.format("YYYY-MM-DD");
}

function getDurationHours(start, end) {
  start = moment(start);
  end = moment(end);
  const minutes = end.diff(start) / (1000 * 60);
  const hours = minutes / 60;
  return hours.toFixed(1);
}

/**
 * Finds the attendee's contact ID by email. If the contact does not
 * exist, create the contact and get the ID.
 * @param {{email: string, name: string}} attendees - The main object containing attendee details.
 * @return {Promise<{ email: { name: string }>}}
 */
async function getAttendeesContactItems(attendees) {
  const emails = attendees.map((invite) => invite.email);

  const mondayGraphql = {
    query: `
  query GetContactByEmailAndPersonType (
    $contactBoardId: ID! # hard-coded
    $email: CompareValue! 
    $emailColId: ID! # hard-coded
    $emailColIdString: String! # hard-coded
    $contactTypeColId: ID! # hard-coded
    $contactTypePersonDropdown: CompareValue! # hard-coded
  ) {
    
    contact_board: boards (
      ids: [$contactBoardId]
    ) {
      
      items_page (
        query_params: {
          rules: [
            {
              column_id: $emailColId
              compare_value: $email
              operator: any_of
            },
            {
              column_id: $contactTypeColId
              compare_value: $contactTypePersonDropdown
              operator: contains_text
            }
          ]
          operator: and
        }
      ) {

        matched_contacts: items {
          id
          name
          column_values (
            ids: [$emailColIdString]
          ) {
            email: text
          }
          
        }
      }
    }
  }
  `,
    variables: {
      contactTypeColId: "dropdown_mkxtjqs2",
      contactBoardId: "8791551092",
      email: emails,
      emailColId: "email_mkvffhnq",
      emailColIdString: "email_mkvffhnq",
      contactTypePersonDropdown: "Person",
    },
  };

  mondayQuery["data"] = mondayGraphql;

  try {
    const res = await axios(mondayQuery);
    const contact_matches =
      res.data.data.contact_board[0].items_page.matched_contacts;

    const non_matches = attendees.reduce((acc, attendee) => {
      const match = contact_matches.find((match) => {
        return match.column_values[0].email == attendee.email;
      });

      return match
        ? acc
        : acc.concat({
            email: attendee.email,
            name: attendee.name,
          });
    }, []);

    const newContacts = await createNewContacts(non_matches);

    const contacts = {
      ...contact_matches.reduce((acc, match) => {
        return {
          ...acc,
          [match.column_values[0].email]: { id: match.id },
        };
      }, {}),
      ...newContacts,
    };

    return contacts;
  } catch (error) {
    throw new Error(error);
  }
}

async function createNewContacts(contacts) {
  if (contacts.length == 0) return {};
  const querySnippets = contacts.map((contact, index) => {
    const columnValues = JSON.stringify({
      [contactBoard.columns.email.id]: {
        email: contact.email,
        text: contact.email,
      },
      [contactBoard.columns.contactType.id]: {
        ids: [contactBoard.columns.contactType.labelIds.person],
      },
    });

    return `
      create_contact_${index}: create_item (
        board_id: $contactBoardId
        item_name: "${contact.name}"
        column_values: ${JSON.stringify(columnValues)}
      ) {
        id
        column_values (
            ids: [$emailColIdString]
          ) {
            email: text
          }
      }
    `;
  });

  const mondayGraphql = {
    query: `
      mutation CreateContact (
        $contactBoardId: ID! # hard-coded
        $emailColIdString: String! # hard-coded
      ) {

        ${querySnippets.join("")}

      }
    `,
    variables: {
      contactBoardId: contactBoard.id,
      emailColIdString: contactBoard.columns.email.id,
    },
  };

  mondayQuery["data"] = mondayGraphql;

  try {
    const res = await axios(mondayQuery);
    const createdContacts = res.data.data;

    const contacts = {};
    for (let key in createdContacts) {
      contacts[createdContacts[key].column_values[0].email] = {
        id: createdContacts[key].id,
      };
    }

    return contacts;
  } catch (error) {
    throw new Error(error);
  }
}

/**
 * Creates a new meeting item
 * @param {*} meeting
 * @param {{email: string, name: string}} contacts
 * @returns {Promise<string>} meeting item Id
 */
async function createMondayMeetingItem(meeting, contacts) {
  const contactIds = [];

  for (let key in contacts) {
    contactIds.push(contacts[key].id);
  }

  const columnValues = {
    [meetingBoard.columns.status.id]: {
      index: meetingBoard.columns.status.index.complete,
    },
    [meetingBoard.columns.date.id]: getDateColumnValue(
      meeting.scheduled_start_time
    ),
    [meetingBoard.columns.meetingLink.id]: {
      url: meeting.url,
      text: "Meeting Recording",
    },
    [meetingBoard.columns.duration.id]: getDurationHours(
      meeting.recording_start_time,
      meeting.recording_end_time
    ),
    [meetingBoard.columns.attendees.id]: {
      item_ids: contactIds,
    },
  };

  const mondayGraphql = {
    query: `
  mutation CreateNewMeetingItem (
    $meetingBoardId: ID!
    $columnValues: JSON
    $itemName: String!
  ) {
    meeting_item: create_item (
      board_id: $meetingBoardId
      item_name: $itemName
      column_values: $columnValues
    ) {
      id
      name
    }
  }`,
    variables: {
      meetingBoardId: meetingBoard.id,
      itemName: meeting.title,
      columnValues: JSON.stringify(columnValues),
    },
  };

  mondayQuery["data"] = mondayGraphql;

  try {
    const res = await axios(mondayQuery);
    return res.data.data.meeting_item.id;
  } catch (error) {
    console.log(error);
    throw new Error(error);
  }
}

/**
 *
 * @param {string} meetingItemId
 * @param {[{
 * description: string,
 * recording_playback_url: string
 * assignee: {name: string, email: string}
 * }]} actionItems
 * @param {{email: {id: string}}} contacts
 */
async function createMondayMeetingSubItems(
  meetingItemId,
  actionItems,
  contacts
) {
  const querySnippets = actionItems.map((item, index) => {
    const contactId = contacts[item.assignee.email].id;

    const columnValues = JSON.stringify({
      [meetingBoard.sub_columns.assigned.id]: { item_ids: [contactId] },
      [meetingBoard.sub_columns.videoPlayback.id]: {
        url: item.recording_playback_url,
        text: "Replay Task Assignment",
      },
    });

    return `
    action_item_${index}: create_subitem(
      parent_item_id: $meetingItemId
      item_name: "${item.description}"
      column_values: ${JSON.stringify(columnValues)}
    ) {
      id
    }
    `;
  });

  const mondayGraphql = {
    query: `
    # sub-items are the meetings action items
    # (or tasks)

    mutation CreateNewMeetingSubItems (
      $meetingItemId: ID! # hard-coded
    ) {

      ${querySnippets.join("")}

    }
    `,
    variables: {
      meetingItemId: meetingItemId,
    },
  };

  mondayQuery["data"] = mondayGraphql;

  try {
    const res = await axios(mondayQuery);
    return res.data.data;
  } catch (error) {
    console.log(error);
    throw new Error(error);
  }
}

async function main() {
  try {
    const meeting = req.body;

    const attendees = getMeetingAttendees(meeting);
    const contacts = await getAttendeesContactItems(attendees);

    const meetingItemId = await createMondayMeetingItem(meeting, contacts);
    await createMondayMeetingSubItems(
      meetingItemId,
      meeting.action_items,
      contacts
    );
  } catch (error) {
    console.log(error);
  }
}

main();
